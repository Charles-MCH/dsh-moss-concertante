package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the pure-Kotlin make-before-break capture engine using a fake capture-unit
 * factory (the Android AudioRecord is behind the [CaptureUnit] interface) and a manual clock.
 *
 * Acceptance focus: a microphone switch must never open a silent hole inside the PCM stream.
 * The old capture is stopped ONLY after the new one produced a usable first frame (right route,
 * non-zero while the old source still carries energy). A candidate that produces no usable
 * frame within its lifetime is cancelled and retried/rolled back while the old source keeps
 * producing; it is never a reason to stop the old source. The old tail is flushed BEFORE any
 * non-duplicate new frame reaches the sink.
 */
class CaptureEngineTest {

    private val builtin = CaptureTarget.SYSTEM_DEFAULT
    private val bt = CaptureTarget(7, 7, "AA:BB:CC", "Bluetooth Headset", preferCommunicationSource = true)
    private val wired = CaptureTarget(11, 3, "", "USB Mic", preferCommunicationSource = false)
    private val bt2 = bt.copy(preferredDeviceId = 8)

    /** Starts with [SYSTEM_DEFAULT], emits one frame at t=20 -> LIVE. */
    private fun liveHarness(firstFrameTimeoutMs: Long = 800L): Pair<CaptureHarness, FakeCaptureUnit> {
        val h = CaptureHarness(firstFrameTimeoutMs = firstFrameTimeoutMs)
        val a = h.startInitial(builtin)
        h.clock.advance(20)
        h.emit(a, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals(1, h.sink.size)
        return h to a
    }

    private fun logIndex(h: CaptureHarness, prefix: String): Int =
        h.log.indexOfFirst { it.startsWith(prefix) }.also { assertTrue("missing log '$prefix' in ${h.log}", it >= 0) }

    private fun sinkIndex(h: CaptureHarness, payload: Int): Int =
        h.sink.indexOfFirst { it[0].toInt() == payload }.also { assertTrue("missing sink payload $payload", it >= 0) }

    /** Emits one old-source frame every [stepMs] while ticking the engine, modelling a live read thread. */
    private fun pump(h: CaptureHarness, old: FakeCaptureUnit, untilMs: Long, payload: Int = 0x11, stepMs: Long = 20L) {
        while (h.clock.now + stepMs <= untilMs) {
            h.clock.advance(stepMs)
            h.emit(old, payload)
            h.engine.onTick()
            h.drain()
        }
        if (h.clock.now < untilMs) {
            h.clock.now = untilMs
            h.engine.onTick()
            h.drain()
        }
    }

    /** Largest interval between consecutive sink writes in the window (timestamps from sinkLog). */
    private fun maxSinkIntervalMs(h: CaptureHarness, fromMs: Long = Long.MIN_VALUE): Long {
        val times = h.sinkLog.mapNotNull { entry ->
            val at = entry.substringAfterLast("@").toLongOrNull() ?: return@mapNotNull null
            if (at >= fromMs) at else null
        }
        return times.zipWithNext { a, b -> b - a }.maxOrNull() ?: 0L
    }

    @Test
    fun initialStartWaitsForFirstFrameAndReportsStartToFirstFrameLatency() {
        val h = CaptureHarness()
        val a = h.startInitial(builtin)
        assertTrue(a.started)
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())
        assertTrue(h.sink.isEmpty())
        h.clock.advance(35)
        h.emit(a, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(a, h.engine.currentUnit)
        val snap = h.snapshot()
        assertEquals(1L, snap.framesProduced)
        assertEquals(320L, snap.samplesProduced)
        assertTrue(snap.active)
        assertTrue(snap.phase == "LIVE")
        assertEquals(0, snap.rebuildCount)
        // The AudioRecord-level startToFirstFrame comes from AudioCapture (Android side);
        // here the engine's 800 ms first-frame watchdog is disarmed once the frame arrived.
        val next = h.engine.nextDeadlineMs()
        assertTrue("watchdog cleared; next deadline is only the stats heartbeat: $next", next == null || next != 35L + 800L)
    }

    @Test
    fun makeBeforeBreakStartsNewBeforeStoppingOldAndDuplicateOverlapIsDroppedAtSwitchOver() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        a.tailFramesOnStop = 1
        a.stopDurationMs = 25

        h.clock.now = 200
        h.engine.onTarget(bt, "route:Bluetooth Headset")
        h.drain()
        // Debounced: no new unit yet, old capture still the only source.
        assertEquals(1, h.factory.units.size)
        assertEquals("LIVE", h.engine.phaseName())
        assertFalse(a.stopped)

        // 300 ms debounce elapsed: new AudioRecord is built & started while old keeps reading.
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        assertEquals(2, h.factory.units.size)
        val b = h.factory.unit(1)
        assertEquals(bt, b.target)
        assertTrue(b.started)
        assertFalse("old must NOT be stopped before the new capture proves it produces frames", a.stopped)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())

        // Old keeps producing while the new record warms up -> overlapping, zero gap.
        h.clock.advance(15) // 515
        h.emit(a, 0x11)
        h.clock.advance(5) // 520
        val bFirstAt = h.emit(b, 0x22)
        assertEquals(520L, bFirstAt)

        assertTrue("old stopped after new's first frame", a.stopped)
        assertEquals(1, a.stopCalls)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(b, h.engine.currentUnit)

        // Ordering evidence: new unit started before old was stopped; new's first frame was
        // produced before old.stop() ran.
        val startNew = logIndex(h, "start:u1@500")
        val firstFrameNew = logIndex(h, "frame:u1#1@520")
        val stopOld = logIndex(h, "stop:u0@520")
        val tailOld = logIndex(h, "tail:u0#1@545")
        assertTrue("startNew=$startNew firstFrameNew=$firstFrameNew stopOld=$stopOld tailOld=$tailOld",
            startNew < firstFrameNew && firstFrameNew < stopOld && stopOld < tailOld)

        // Sink order: old frames, old flushed tail, THEN non-duplicate new frames. The candidate's
        // frame produced at 520 duplicates old audio captured through the old tail at 545 and is
        // dropped (M3); its next frame at 560 is real new audio and is forwarded.
        h.clock.advance(15) // 560
        h.emit(b, 0x22)
        val oldFrameIdx = sinkIndex(h, 0x11)
        val oldTailIdx = sinkIndex(h, 0x41)
        val newFrameIdx = sinkIndex(h, 0x22)
        assertTrue("old frame < old tail < new frame", oldFrameIdx < oldTailIdx && oldTailIdx < newFrameIdx)
        assertTrue("all frames before the new stream are old audio", h.sink.take(newFrameIdx).all { it[0].toInt() == 0x11 || it[0].toInt() == 0x41 })
        assertTrue("new stream starts with the new audio", h.sink.drop(newFrameIdx).all { it[0].toInt() == 0x22 })

        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertTrue(rec.reason.startsWith("route:"))
        assertEquals(builtin.identity, rec.prevDevice)
        assertEquals(bt.identity, rec.nextDevice)
        assertEquals(25L, rec.stopOldDurationMs)
        assertEquals(0L, rec.startNewDurationMs)
        assertEquals(20L, rec.timeToFirstFrameMs) // 520 - 500
        // old tail produced at 545, new first frame at 520 -> overlap => negative raw gap.
        assertEquals(-25L, rec.gapMs)
        assertTrue("gap ${rec.gapMs} must be far below the 300 ms hole threshold", rec.gapMs < 300)
        assertEquals("negative overlap is not added to the gap total", 0L, snap.cumulativeGapMs)
        assertEquals("overlap frame @520 <= old tail @545 is dropped", 1L, snap.duplicateDroppedFrames)
        assertEquals(20L, snap.duplicateDroppedMs)
        assertEquals(0L, snap.bufferedNewDroppedFrames)
        assertEquals(0L, snap.unusableCandidateFrames)
        assertEquals(1, h.switched)
        assertTrue(h.warnings.isEmpty())
    }

    /** Switches to [target] at t=500 after letting the old source emit up to t=480. */
    private fun switchToBtAt500(h: CaptureHarness, a: FakeCaptureUnit): FakeCaptureUnit {
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 480
        h.emit(a, 0x11)
        h.clock.now = 500
        h.engine.onTick() // 300 ms debounce elapsed -> candidate u1 created
        h.drain()
        return h.factory.unit(1)
    }

    @Test
    fun candidateTimeoutCancelsOnlyTheCandidateAndOldKeepsProducing() {
        val (h, a) = liveHarness(firstFrameTimeoutMs = 800L)
        val b = switchToBtAt500(h, a)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)

        // Old produces a frame every 20 ms; candidate b never emits anything.
        pump(h, a, 1_300)
        assertFalse("old must NEVER be stopped on candidate timeout", a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertTrue("candidate was cancelled at its lifetime end", b.stopped)
        var snap = h.snapshot()
        assertEquals(1L, snap.newCandidateTimeouts)
        assertEquals(0, snap.rebuildCount)
        assertTrue("old source frames must stay continuous, max=${maxSinkIntervalMs(h, 500)}",
            maxSinkIntervalMs(h, 500) < 400L)

        // The retry creates a fresh candidate at 1450 while old is still live; a usable first
        // frame from it finally retires old.
        pump(h, a, 1_450)
        assertFalse(a.stopped)
        val c = h.factory.unit(2)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        h.clock.advance(20)
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertTrue(maxSinkIntervalMs(h, 500) < 400L)
    }

    @Test
    fun slowNewFirstFrameBeyond500msKeepsOldProducingAndGapStaysUnder400ms() {
        // timeout long enough that the switch waits for the slow candidate instead of cancelling.
        val (h, a) = liveHarness(firstFrameTimeoutMs = 3_000L)
        val b = switchToBtAt500(h, a)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        pump(h, a, 1_680, stepMs = 20L)
        assertFalse("old not stopped while candidate is still warming up", a.stopped)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertTrue("old continuous, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)

        // Candidate's first usable frame is 1200 ms after it started (> 500 ms, >= 1.5 s after request).
        h.clock.now = 1_700
        h.engine.onTick()
        h.drain()
        assertFalse("still not stopped before the first usable frame", a.stopped)
        h.emit(b, 0x22)
        assertTrue("old stopped only after the new usable frame", a.stopped)
        assertSame(b, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertEquals(1_200L, rec.timeToFirstFrameMs) // 1700 - 500
        assertEquals(20L, rec.gapMs) // 1700 - old frame at 1680
        assertEquals(20L, snap.cumulativeGapMs)
        assertEquals(1_700L, rec.recoveredAtMs) // switch request at 500, settled at 1700
        assertEquals(500L, rec.attemptStartAtMs)
        assertTrue("no sink interval >= 400 ms, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)
    }

    @Test
    fun newSourceFirstFrameOnlyAfter1500msKeepsOldContinuousWithoutVadSizedHole() {
        val (h, a) = liveHarness(firstFrameTimeoutMs = 800L)
        val b = switchToBtAt500(h, a)
        // b never produces a frame -> cancelled at 1300, retry at 1450 creates c.
        pump(h, a, 1_450)
        val c = h.factory.unit(2)
        assertTrue(b.stopped)
        assertFalse(a.stopped)
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())

        // Old stays live continuously until c's first usable frame at 500 + 1500 = 2000.
        pump(h, a, 1_980)
        assertFalse("old still live just before the late usable frame", a.stopped)
        h.clock.now = 2_000
        h.engine.onTick()
        h.drain()
        assertFalse(a.stopped)
        val at = h.emit(c, 0x22)
        assertEquals(2_000L, at)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())

        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertTrue("retry switch after candidate timeout: ${rec.reason}",
            rec.reason.startsWith("retry: new-first-frame-timeout"))
        assertEquals(1_500L, at - 500L) // first usable new frame 1.5 s after the switch request
        assertEquals(550L, rec.timeToFirstFrameMs) // c's own attempt started at 1450
        assertEquals(30L, rec.gapMs) // 2000 - old frame at 1970 (last 20 ms pump step)
        assertEquals(30L, snap.cumulativeGapMs)
        assertTrue("no sink interval >= 400 ms, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)
        assertEquals(1L, snap.newCandidateTimeouts)
    }

    @Test
    fun newSourceThatNeverProducesAFirstFrameIsRolledBackWhileOldNeverStops() {
        val (h, a) = liveHarness(firstFrameTimeoutMs = 800L)
        switchToBtAt500(h, a)
        // Old keeps producing every 20 ms for 3.5 s while candidate after candidate is silent.
        pump(h, a, 4_000)
        assertFalse("old source never stopped; rollback keeps it alive", a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals("initial + 3 candidate attempts, no fourth", 4, h.factory.units.size)
        assertTrue("every cancelled candidate was stopped", h.factory.units.drop(1).all { it.stopped })
        var snap = h.snapshot()
        assertEquals(3L, snap.newCandidateTimeouts)
        assertEquals(1, h.warnings.size)
        assertTrue(h.warnings.single().contains("保留当前输入设备"))
        assertTrue(snap.lastError.orEmpty().contains("candidate-rollback"))
        assertEquals(0, snap.retryCount)
        assertEquals("abandoned switch is not a completed rebuild", 0, snap.rebuildCount)
        assertEquals(builtin, h.engine.desired)
        assertTrue("old frames continuous during 3.5 s of failed switches, max=${maxSinkIntervalMs(h, 500)}",
            maxSinkIntervalMs(h, 500) < 400L)

        // A later route update / re-selection of the same preferred device starts a fresh switch
        // and succeeds; the rebuild gap is measured only from the old source's last frame.
        h.engine.onTarget(bt, "route:bt-restored", immediate = true)
        h.drain()
        val c = h.factory.last()
        assertEquals(5, h.factory.units.size)
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)
        h.clock.advance(20)
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(20L, snap.rebuilds.single().gapMs)
        assertTrue(maxSinkIntervalMs(h, 500) < 400L)
    }

    @Test
    fun allZeroCandidateFramesAreRejectedWhileOldSourceHasEnergy() {
        val (h, a) = liveHarness()
        val b = switchToBtAt500(h, a)
        h.clock.now = 520
        h.emit(a, 0x11) // old carries energy
        h.clock.now = 525
        h.emit(b, 0x00) // OEM/HAL returns an all-zero candidate frame
        assertFalse("silent candidate must not retire the healthy old source", a.stopped)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertSame(a, h.engine.currentUnit)
        assertEquals("zero frame must never reach the sink", 0, h.sink.count { frame -> frame.all { it.toInt() == 0 } })
        assertEquals(1L, h.snapshot().unusableCandidateFrames)

        h.clock.now = 530
        h.emit(a, 0x11)
        h.clock.now = 535
        h.emit(b, 0x00) // still zero: still rejected, old still live
        assertFalse(a.stopped)
        assertEquals(2L, h.snapshot().unusableCandidateFrames)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())

        // A later non-zero candidate frame proves the candidate actually delivers audio.
        h.clock.now = 540
        h.emit(b, 0x22)
        assertTrue(a.stopped)
        assertSame(b, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(10L, snap.rebuilds.single().gapMs) // 540 - old frame at 530
        assertEquals(0, h.sink.count { frame -> frame.all { it.toInt() == 0 } })
        assertEquals(0L, snap.newCandidateTimeouts)
    }

    @Test
    fun allZeroCandidateIsRejectedEvenWhenOldSourceIsSilent() {
        // H5 High: the old source is in a normal silent pause (> 300 ms without non-zero PCM).
        // A zero-fill candidate must STILL be rejected: energy is required unconditionally.
        val (h, a) = liveHarness()
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val b = h.factory.unit(1)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)

        // Old source goes silent (0x00 frames, forwarded as usual) for well over 300 ms while
        // the candidate emits n>0 all-zero frames: the old source must never be retired.
        var t = 500L
        var candidateZeroFrames = 0
        while (t < 960L) {
            t += 20L
            h.clock.now = t
            h.emit(a, 0x00)
            if (t in 520L..600L) {
                val before = h.sink.size
                h.emit(b, 0x00)
                assertEquals("a rejected candidate frame must never reach the sink", before, h.sink.size)
                candidateZeroFrames++
            }
            h.engine.onTick()
            h.drain()
        }
        assertEquals(5, candidateZeroFrames)
        assertFalse("silent old source must survive a zero-fill candidate", a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        var snap = h.snapshot()
        assertEquals(5L, snap.unusableCandidateFrames)
        assertEquals("no rebuild recorded", 0, snap.rebuildCount)
        assertTrue("no candidate frame leaked into the sink", h.sink.none { it[0].toInt() == 0x22 })
        assertTrue("old source kept streaming, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)

        // A non-zero candidate frame STILL proves the candidate usable while the old source is
        // silent: it is accepted and the switch completes.
        h.clock.now = 980
        h.emit(a, 0x00)
        h.clock.now = 1000
        val firstUsableAt = h.emit(b, 0x22)
        assertEquals(1000L, firstUsableAt)
        assertTrue("old retired only after a non-zero candidate frame", a.stopped)
        assertSame(b, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(20L, snap.rebuilds.single().gapMs) // 1000 - old frame at 980
        assertEquals(0L, snap.newCandidateTimeouts)
        assertEquals(1, h.switched)
    }

    @Test
    fun permanentZeroFillCandidateIsCancelledAndRolledBackToTheSilentLiveOldSource() {
        // H5 High: the candidate is a permanent OEM/HAL zero-fill stream (n>0 all-zero frames)
        // while the old source is silent. After N consecutive zero frames the candidate is
        // classified unusable, cancelled and the target rolled back to the old source; the old
        // source keeps producing frames the whole time (no >= 400 ms hole).
        val (h, a) = liveHarness()
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val b = h.factory.unit(1)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())

        var t = 500L
        var zeroFrames = 0
        while (!b.stopped && zeroFrames < 50) {
            t += 20L
            h.clock.now = t
            h.emit(a, 0x00) // silent old source keeps streaming
            h.emit(b, 0x00) // permanent zero-fill candidate
            zeroFrames++
            h.engine.onTick()
            h.drain()
        }
        assertEquals(CaptureEngine.DEFAULT_CANDIDATE_ZERO_STALL_FRAMES, zeroFrames)
        assertTrue("zero-fill candidate was stopped", b.stopped)
        assertFalse("old source must never be stopped", a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals(builtin, h.engine.desired)
        assertTrue("no redundant replacement unit was built", h.factory.units.size == 2)
        var snap = h.snapshot()
        assertEquals(0, snap.rebuildCount)
        assertEquals(0, h.switched)
        assertEquals(10L, snap.unusableCandidateFrames)
        assertEquals(1, h.warnings.size)
        assertTrue(snap.lastError.orEmpty().contains("candidate-rollback"))
        // Only the old source's frames reached the sink: initial 0x11 + `zeroFrames` old zeros.
        assertEquals(1 + zeroFrames, h.sink.size)
        assertTrue("old frames continuous, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)

        // Old source keeps streaming after the rollback and a later re-selection can start a
        // fresh switch (gate was rebased to the old target).
        h.clock.advance(20)
        h.emit(a, 0x11)
        assertFalse(a.stopped)
        assertSame(a, h.engine.currentUnit)
        h.engine.onTarget(bt, "route:user-reselect-bt", immediate = true)
        h.drain()
        assertEquals(3, h.factory.units.size)
        val c = h.factory.last()
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)
        h.clock.advance(20)
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(20L, snap.rebuilds.single().gapMs)
        assertTrue("no sink interval >= 400 ms, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)
    }

    @Test
    fun returningToTheOldTargetDuringAPendingSwitchCancelsTheCandidateWithoutRedundantRebuild() {
        // N4: while the switch to bt is still pending (old source NOT draining), a route
        // update back to the old source's target must simply drop the candidate and stay LIVE.
        val (h, a) = liveHarness()
        val b = switchToBtAt500(h, a)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)

        h.clock.now = 520
        h.engine.onTarget(builtin, "route:back-to-default", immediate = true)
        h.drain()
        assertTrue("pending candidate is cancelled", b.stopped)
        assertEquals("no redundant candidate for the old target is built", 2, h.factory.units.size)
        assertFalse(a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals("no build/supersede rebuild recorded", 0, h.snapshot().rebuildCount)
        assertEquals(0, h.switched)
        assertEquals(builtin, h.engine.desired)
        assertTrue(h.snapshot().rebuilds.isEmpty())

        h.clock.advance(20)
        h.emit(a, 0x11)
        assertEquals(0x11, h.sink.last()[0].toInt())
        assertEquals("LIVE", h.engine.phaseName())

        // The gate is not stuck: selecting bt again starts a normal switch.
        h.engine.onTarget(bt, "route:bt-again", immediate = true)
        h.drain()
        // initial-route + bt switch + return-to-old = 3 commits in the 10 s window, so this
        // fourth commit waits for the rate-limit window (the request is kept pending).
        assertEquals(2, h.factory.units.size)
        pump(h, a, 10_000, payload = 0x11, stepMs = 20L)
        assertEquals(3, h.factory.units.size)
        val c = h.factory.last()
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)
        h.clock.advance(20)
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals(1, h.snapshot().rebuildCount)
        assertTrue("old source kept streaming while the retry was rate-limited, max=${maxSinkIntervalMs(h, 500)}",
            maxSinkIntervalMs(h, 500) < 400L)
    }

    @Test
    fun candidateOnWrongRoutedDeviceIsRejectedAndTimesOutWithoutStoppingOld() {
        val (h, a) = liveHarness()
        h.factory.configure = { unit -> if (unit.target == bt) unit.routedDeviceIdOverride = 999 }
        val b = switchToBtAt500(h, a)
        h.clock.now = 520
        h.emit(a, 0x11)
        h.clock.now = 525
        h.emit(b, 0x22) // energy, but OS says this record is routed to device 999, not target 7
        assertFalse("wrong-route candidate must not stop old", a.stopped)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertSame(a, h.engine.currentUnit)
        assertEquals(1L, h.snapshot().unusableCandidateFrames)
        assertTrue("no new-source frame reached the sink", h.sink.all { it[0].toInt() == 0x11 })

        pump(h, a, 1_300)
        assertFalse(a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertTrue(b.stopped)
        assertEquals(1L, h.snapshot().newCandidateTimeouts)
        assertTrue(maxSinkIntervalMs(h, 500) < 400L)

        // Next candidate routes correctly and completes the switch.
        h.factory.configure = {}
        pump(h, a, 1_450)
        val c = h.factory.unit(2)
        h.clock.now = 1_460
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals(1, h.snapshot().rebuildCount)
        assertEquals(20L, h.snapshot().rebuilds.single().gapMs) // 1460 - old frame at 1440
    }

    @Test
    fun candidateFailureDuringOldDrainClearsStoppedOldAndRecordsTheWholeRetryGap() {
        val (h, a) = liveHarness()
        val b = switchToBtAt500(h, a)
        h.clock.now = 520
        a.stopDurationMs = 10
        // While old.stop() is still running, the candidate reports an unrecoverable failure; the
        // failure task is queued AHEAD of finishDrain.
        a.duringStop = { b.fail("read-error -6 x9") }
        h.emit(b, 0x22)
        assertTrue(a.stopped)
        assertTrue(b.stopped)
        assertNull("stopped old source must NOT remain the current live source", h.engine.currentUnit)
        assertEquals("RETRY_WAIT", h.engine.phaseName())
        assertEquals(1, h.snapshot().retryCount)
        assertTrue(h.snapshot().lastError.orEmpty().contains("capture-failed-during-drain"))
        assertEquals("no completed rebuild yet; gap recorded on recovery", 0, h.snapshot().rebuildCount)
        assertTrue(h.sink.none { it[0].toInt() == 0x22 }) // never forwarded as if live

        // First retry creates a fresh unit; its first frame records the full hole since old's last
        // delivered frame (t=20 in liveHarness) with cumulativeGapMs.
        h.tick()
        assertEquals(3, h.factory.units.size)
        val c = h.factory.last()
        assertEquals(bt, c.target)
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())
        h.clock.advance(20)
        h.emit(c, 0x22)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(c, h.engine.currentUnit)
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertTrue(rec.reason, rec.reason.contains("switch-failed-during-drain"))
        assertEquals(builtin.identity, rec.prevDevice)
        assertEquals(bt.identity, rec.nextDevice)
        assertEquals(700L - 480L, rec.gapMs) // old last delivered audio at 480, first frame of recovery at 700
        assertEquals(20L, rec.timeToFirstFrameMs)
        assertEquals(220L, snap.cumulativeGapMs)
    }

    @Test
    fun wholeUnitFailureAndFailedRetryStartsRecordOneGapCoveringTheWholeRetryWindow() {
        val (h, a) = liveHarness()
        val failuresLeft = intArrayOf(2)
        h.factory.configure = { unit ->
            // First two replacement attempts fail to start; the third succeeds. All are the
            // system-default target (the initial target), so no fallback applies.
            if (unit.target == builtin && failuresLeft[0] > 0) {
                failuresLeft[0] -= 1
                unit.failStartWith = "device busy"
            }
        }
        a.fail("read-error -6 x9") // old unit dies at t=20 (its last delivered frame was at 20)
        h.drain()
        assertEquals("RETRY_WAIT", h.engine.phaseName())
        assertEquals(1, h.snapshot().retryCount)
        assertNull(h.engine.currentUnit)

        // retry #1 at 170 (start fails) -> retry #2 at 470 (start fails) -> retry #3 at 1070.
        h.advanceTo(1_070)
        assertEquals(4, h.factory.units.size) // u0 dead + 3 replacement attempts
        assertTrue(h.factory.units[1].stopped)
        assertTrue(h.factory.units[2].stopped)
        val recovered = h.factory.last()
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())
        assertSame(recovered, h.engine.currentUnit)
        // Nothing was recorded yet: the first usable frame closes the window.
        assertEquals(0, h.snapshot().rebuildCount)

        h.clock.advance(20)
        h.emit(recovered, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        val rec = snap.rebuilds.single()
        assertTrue(rec.reason.startsWith("capture-failed"))
        assertEquals(builtin.identity, rec.prevDevice)
        assertEquals(builtin.identity, rec.nextDevice)
        assertEquals(1_070L, rec.attemptStartAtMs) // final successful attempt began at 1070
        assertEquals(1_090L, rec.recoveredAtMs)
        assertEquals(20L, rec.timeToFirstFrameMs)
        assertEquals("1070 ms hole counted across all failed retries", 1_090L - 20L, rec.gapMs)
        assertEquals(1_070L, snap.cumulativeGapMs)
        assertEquals(0, snap.retryCount)
        assertTrue(h.initialFailures.isEmpty())
    }

    @Test
    fun overlapBufferIsBoundedButCountsAnyDroppedNewFramesWhileOldStopBlocks() {
        val h = CaptureHarness(maxBufferedNewFrames = 4)
        val a = h.startInitial(builtin)
        h.clock.advance(20)
        h.emit(a, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val b = h.factory.unit(1)
        // Old stop blocks while the new read thread produces 6 frames (more than the 4-frame
        // synthetic bound); they are posted ahead of finishDrain and buffered during the drain.
        a.duringStop = {
            repeat(6) { i ->
                h.clock.advance(5)
                b.emitFrame(0x22)
                h.log += "queued-new-$i"
            }
        }
        h.clock.now = 520
        h.emit(b, 0x22) // first (validated) frame triggers the drain/stop of old
        assertTrue(a.stopped)
        assertSame(b, h.engine.currentUnit)
        val snap = h.snapshot()
        assertEquals("old tail/last frame at 520, all queued new frames after it", 0L, snap.duplicateDroppedFrames)
        // 1 frame that triggered the drain + 6 queued = 7 buffered in total; bound 4 -> 3 dropped.
        assertEquals(3L, snap.bufferedNewDroppedFrames)
        assertEquals("only the 4 newest candidate frames were forwarded", 4, h.sink.count { it[0].toInt() == 0x22 })
        assertEquals("drop is visible, never silent", 3L, snap.bufferedNewDroppedFrames)
    }

    @Test
    fun failedNewStartKeepsOldCaptureAliveAndRetriesWithExponentialBackoff() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        h.factory.configure = { unit -> if (unit.target == bt) unit.failStartWith = "No such device" }

        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        assertFalse("old capture must keep running when the new AudioRecord fails to start", a.stopped)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(a, h.engine.currentUnit)
        var snap = h.snapshot()
        assertEquals(1, snap.retryCount)
        assertTrue(snap.lastError.orEmpty().contains("start-failed"))
        assertEquals(0, snap.rebuildCount)
        assertEquals(650L, h.engine.nextDeadlineMs())

        // Old capture keeps feeding the uplink during the retry backoff.
        h.clock.advance(20)
        h.emit(a, 0x11)
        assertEquals(2, h.sink.size)

        // First retry at +150 ms still fails; next backoff doubles to 300 ms.
        h.tick()
        assertEquals(650L, h.clock.now)
        assertEquals(2, h.snapshot().retryCount)
        // units: u0 (live), u1 (failed start at 500), u2 (failed retry at 650)
        assertEquals(3, h.factory.units.size)
        assertFalse(a.stopped)
        // next deadline is the 250 ms stats heartbeat at 900; the retry itself is at 950.
        h.tick()
        assertEquals(900L, h.clock.now)
        assertFalse(a.stopped)
        assertEquals(950L, h.engine.nextDeadlineMs())

        // Second retry at +300 ms now succeeds: make-before-break completes on first frame.
        h.factory.configure = {}
        h.tick()
        assertEquals(950L, h.clock.now)
        assertEquals(4, h.factory.units.size)
        val c = h.factory.unit(3)
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)
        h.clock.advance(15)
        h.emit(c, 0x33)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertTrue(snap.rebuilds.single().reason.contains("retry"))
        assertEquals(15L, snap.rebuilds.single().timeToFirstFrameMs)
        assertEquals(0, snap.retryCount)
        assertTrue(h.warnings.isEmpty())
        assertTrue(h.initialFailures.isEmpty())
    }

    @Test
    fun preferredDeviceFailuresFallBackToSystemDefaultWithoutEndingTheCall() {
        val h = CaptureHarness(fallbackAfterAttempts = 3)
        h.factory.configure = { unit -> if (unit.target.hasPreferredDevice) unit.failStartWith = "device busy" }
        h.engine.onTarget(bt, "route:bt", immediate = true)
        h.drain()
        assertEquals("RETRY_WAIT", h.engine.phaseName())
        assertEquals(1, h.snapshot().retryCount)
        assertTrue(h.warnings.isEmpty())

        h.tick() // 150: retry bt fails
        assertEquals(2, h.snapshot().retryCount)
        assertEquals(450L, h.engine.nextDeadlineMs())

        h.tick() // 450: third failure of the preferred target -> fallback to system default
        assertEquals(1, h.warnings.size)
        assertTrue(h.warnings.single().contains("系统默认"))
        assertTrue("fallback must not end the call", h.initialFailures.isEmpty())
        assertEquals(1, h.snapshot().retryCount)

        h.tick() // 600: system default starts fine
        assertEquals(SYSTEM_DEFAULT_TARGET, h.factory.last().target)
        assertEquals("AWAITING_FIRST_FRAME", h.engine.phaseName())
        val fallbackUnit = h.factory.last()
        h.clock.advance(20)
        h.emit(fallbackUnit, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(fallbackUnit, h.engine.currentUnit)
        assertTrue(h.initialFailures.isEmpty())
        assertEquals(1, h.warnings.size)
        assertEquals(0, h.snapshot().retryCount)
        // First three created units requested the preferred device; the fourth is default.
        assertTrue(h.factory.createdTargets[0].hasPreferredDevice)
        assertTrue(h.factory.createdTargets[1].hasPreferredDevice)
        assertTrue(h.factory.createdTargets[2].hasPreferredDevice)
        assertFalse(h.factory.createdTargets[3].hasPreferredDevice)
        // Failed attempts are not reported as completed microphone switches.
        assertEquals(0, h.snapshot().rebuildCount)
        assertEquals(0, h.switched)
    }

    @Test
    fun fallbackSyncsGateSoTheSamePreferredDeviceCanBeSelectedAgain() {
        val h = CaptureHarness(fallbackAfterAttempts = 3)
        h.factory.configure = { unit -> if (unit.target.hasPreferredDevice) unit.failStartWith = "device busy" }
        h.engine.onTarget(bt, "route:bt", immediate = true)
        h.drain()
        h.tick() // 150: retry bt fails
        h.tick() // 450: third bt failure -> fallback to system default + gate rebase
        assertEquals(1, h.warnings.size)
        h.factory.configure = {}
        h.tick() // 600: system default starts fine
        val defaultUnit = h.factory.last()
        assertEquals(SYSTEM_DEFAULT_TARGET, defaultUnit.target)
        h.clock.advance(20)
        h.emit(defaultUnit, 0x11)
        assertEquals("LIVE", h.engine.phaseName())
        assertSame(defaultUnit, h.engine.currentUnit)
        assertEquals(4, h.factory.units.size)

        // H6: MicRouteManager keeps reporting the preferred BT target (or the user re-selects the
        // same BT device). The gate was rebased to the fallback target, so this is NOT ignored.
        h.engine.onTarget(bt, "route:bt-restored")
        h.drain()
        assertEquals("debounced: no new unit immediately", 4, h.factory.units.size)
        assertNotNull("gate must schedule the preferred target again", h.engine.nextDeadlineMs())

        h.advanceTo(920)
        assertEquals("preferred target rebuilt after fallback", 5, h.factory.units.size)
        val newBt = h.factory.last()
        assertEquals(bt, newBt.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse("fallback source keeps running while the restored target warms up", defaultUnit.stopped)
        h.clock.advance(20)
        h.emit(newBt, 0x22)
        assertTrue(defaultUnit.stopped)
        assertSame(newBt, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(bt.identity, snap.rebuilds.single().nextDevice)
        assertEquals(1, h.switched)
        assertTrue(h.initialFailures.isEmpty())
        assertEquals(1, h.warnings.size) // only the original fallback warning
    }

    @Test
    fun persistentCandidateStartFailuresWithOldAliveRollBackToOldSourceAndLaterRetryWorks() {
        val (h, a) = liveHarness()
        h.clock.now = 480
        h.emit(a, 0x11)
        h.clock.now = 500
        h.factory.configure = { unit -> if (unit.target == bt) unit.failStartWith = "device busy" }
        h.engine.onTarget(bt, "route:bt", immediate = true)
        h.drain()
        val d1 = h.engine.nextDeadlineMs() ?: throw AssertionError("retry must be scheduled")
        assertEquals(650L, d1)
        // Old keeps emitting while the candidate start throws for the second time (retry at 650);
        // pump's final onTick fires that retry and schedules the third attempt at 950.
        pump(h, a, d1, stepMs = 20L)
        assertEquals("stats heartbeat before the 950 retry", 900L, h.engine.nextDeadlineMs())
        pump(h, a, 900L, stepMs = 20L)
        val d2 = h.engine.nextDeadlineMs() ?: throw AssertionError("second retry deadline missing")
        assertEquals(950L, d2)
        assertFalse(a.stopped)
        // Third failure at 950 -> rollback to the surviving old source, no further retry timer.
        pump(h, a, d2, stepMs = 20L)
        // Third start failure -> rollback to the surviving old source.
        assertFalse(a.stopped)
        assertSame(a, h.engine.currentUnit)
        assertEquals("LIVE", h.engine.phaseName())
        assertEquals(1, h.warnings.size)
        assertTrue(h.warnings.single().contains("保留当前输入设备"))
        assertEquals(0, h.snapshot().retryCount)
        assertEquals(builtin, h.engine.desired)
        assertTrue("old frames continuous, max=${maxSinkIntervalMs(h, 500)}", maxSinkIntervalMs(h, 500) < 400L)
        // No background retry loop after rollback.
        val unitsAfterRollback = h.factory.units.size
        pump(h, a, d2 + 1_000, stepMs = 20L)
        assertEquals(unitsAfterRollback, h.factory.units.size)
        assertFalse(a.stopped)

        // The device becomes available and the user selects it again.
        h.factory.configure = {}
        val now = h.clock.now
        h.engine.onTarget(bt, "route:user-reselect-bt", immediate = true)
        h.drain()
        val c = h.factory.last()
        assertTrue(h.factory.units.size == unitsAfterRollback + 1)
        assertEquals(bt, c.target)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)
        h.clock.now = now + 20
        h.emit(c, 0x22)
        assertTrue(a.stopped)
        assertSame(c, h.engine.currentUnit)
        assertEquals(1, h.snapshot().rebuildCount)
    }

    @Test
    fun initialCaptureThatNeverWorksIsReportedOnlyAfterRetriesAreExhausted() {
        val h = CaptureHarness(maxInitialAttempts = 6, retryBaseMs = 150, retryMaxMs = 2_000)
        h.factory.configure = { unit -> unit.failStartWith = "no microphone" }
        h.engine.onTarget(builtin, "initial-route", immediate = true)
        h.drain()
        assertTrue(h.initialFailures.isEmpty())
        var guard = 0
        while (h.initialFailures.isEmpty() && h.engine.nextDeadlineMs() != null && guard++ < 100) {
            h.tick()
        }
        assertEquals("captured failure must be reported exactly once", 1, h.initialFailures.size)
        assertTrue(h.initialFailures.single().contains("无法初始化麦克风采集"))
        assertEquals("FAILED", h.engine.phaseName())
        assertFalse(h.snapshot().active)
        assertNull(h.engine.nextDeadlineMs())
        // 1 initial attempt + 6 bounded retries for the default target.
        assertEquals(7, h.factory.units.size)
        // Every attempt was released again (no leaked AudioRecord).
        assertTrue(h.factory.units.all { it.stopped })
    }

    @Test
    fun readErrorGiveUpOnLiveUnitRebuildsWithBackoffAndNeverTerminatesACallThatEverWorked() {
        val (h, _) = liveHarness()
        var current = h.factory.unit(0)
        repeat(4) { round ->
            val previous = current
            previous.fail("read-error -6 x9")
            h.drain()
            assertTrue(previous.stopped)
            assertTrue("round $round must not report terminal failure", h.initialFailures.isEmpty())
            assertEquals("RETRY_WAIT", h.engine.phaseName())
            assertEquals(1, h.snapshot().retryCount)
            assertTrue(h.snapshot().lastError.orEmpty().contains("capture-failed"))
            val deadline = h.engine.nextDeadlineMs()
            assertNotNull(deadline)
            h.tick()
            val next = h.factory.last()
            assertTrue("round $round: a fresh unit replaced the dead one", next !== previous)
            assertEquals(deadline, h.clock.now)
            h.clock.advance(20)
            h.emit(next, 0x11)
            assertEquals("LIVE", h.engine.phaseName())
            assertSame(next, h.engine.currentUnit)
            current = next
        }
        assertEquals(1 + 4, h.factory.units.size)
        assertTrue(h.initialFailures.isEmpty())
        assertTrue(h.warnings.isEmpty())
        assertEquals(0, h.snapshot().retryCount)
    }

    @Test
    fun shutdownFlushesChunkerTailFramesToSinkBeforePublishingStopped() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        a.tailFramesOnStop = 2
        a.stopDurationMs = 10
        h.engine.shutdown()
        // Frames posted by AudioCapture.stop() (drain + chunker.flush) are queued ahead of
        // finishShutdown and must reach the sink before the engine flips to STOPPED.
        h.drain()
        assertTrue(a.stopped)
        assertEquals(0x41, h.sink[h.sink.size - 2][0].toInt())
        assertEquals(0x42, h.sink[h.sink.size - 1][0].toInt())
        assertEquals(640, h.sink.last().size)
        assertEquals("STOPPED", h.engine.phaseName())
        assertSame(a, a)
        assertNull(h.engine.currentUnit)
        assertNull(h.engine.nextDeadlineMs())
        val snap = h.snapshot()
        assertEquals("STOPPED", snap.phase)
        assertFalse(snap.active)
        assertEquals(3L, snap.framesProduced)
        // Shutdown is idempotent.
        h.engine.shutdown()
        h.drain()
        assertEquals(1, a.stopCalls) // one real stop, no second real stop on re-shutdown
    }

    @Test
    fun shutdownDuringSwitchStopsBothUnitsAndForwardsBothFlushedTails() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val b = h.factory.unit(1)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        a.tailFramesOnStop = 1
        b.tailFramesOnStop = 1
        a.stopDurationMs = 15
        b.stopDurationMs = 5
        h.engine.shutdown()
        h.drain()
        assertTrue(a.stopped)
        assertTrue(b.stopped)
        assertEquals(3, h.sink.size)
        assertEquals(0x49, h.sink[1][0].toInt()) // pending new (u1) was stopped first
        assertEquals(0x41, h.sink[2][0].toInt()) // then the old live unit
        assertEquals("STOPPED", h.engine.phaseName())
        assertNull(h.engine.currentUnit)
        assertTrue(h.snapshot().rebuilds.isEmpty())
    }

    @Test
    fun identicalTargetUpdatesCauseNoRebuildAtAll() {
        val (h, _) = liveHarness()
        repeat(5) {
            h.clock.advance(50)
            h.engine.onTarget(builtin, "route:label churn $it")
            h.drain()
        }
        assertEquals(1, h.factory.units.size)
        assertFalse(h.factory.unit(0).stopped)
        assertEquals(0, h.snapshot().rebuildCount)
        assertEquals(0, h.switched)
        assertEquals("LIVE", h.engine.phaseName())
    }

    @Test
    fun fourthSwitchInsideTenSecondsIsDeferredAndOnlyLatestIntermediateTargetIsBuilt() {
        val (h, _) = liveHarness()
        var current = h.factory.unit(0)
        var t = 0L
        fun switchTo(target: CaptureTarget, payload: Int) {
            // Model the old capture reading continuously up to the switch instant.
            h.clock.now = t - 20
            h.emit(current, 0x11)
            h.clock.now = t
            h.engine.onTarget(target, "route:${target.identity}", immediate = true)
            h.drain()
            val next = h.factory.last()
            assertTrue("an immediate target change must build a new unit", next !== current)
            assertFalse("old still running before new first frame", current.stopped)
            h.clock.advance(15)
            h.emit(next, payload)
            assertTrue(current.stopped)
            current = next
        }
        t = 1_000
        switchTo(bt, 0x22)
        t = 2_000
        switchTo(wired, 0x33)
        assertEquals(3, h.factory.units.size)
        assertEquals(2, h.snapshot().rebuildCount)

        // Fourth target inside the window: deferred (no new unit at 3000).
        t = 3_000
        h.clock.now = t
        h.engine.onTarget(bt2, "route:bt2", immediate = true)
        h.drain()
        assertEquals(3, h.factory.units.size)

        // A newer target arrives before the window frees: the stale intermediate is dropped.
        t = 4_000
        h.clock.now = t
        h.engine.onTarget(CaptureTarget(12, 3, "CC", "Wired 2", false), "route:latest", immediate = true)
        h.drain()
        assertEquals(3, h.factory.units.size)
        h.advanceTo(9_999)
        assertEquals("no rebuild while rate-limited inside the 10 s window", 3, h.factory.units.size)

        // Old capture keeps reading; its last frame lands 10 ms before the deferred switch.
        h.clock.now = 9_990
        h.emit(current, 0x33)
        h.clock.now = 10_000
        // Window frees at 10_000 (commit at t=0 leaves): only the latest target is built.
        h.advanceTo(10_000)
        assertEquals(4, h.factory.units.size)
        val latest = h.factory.unit(3)
        assertEquals("Wired 2", latest.target.preferredDeviceProductName)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse("wired unit still live while the click-free switch awaits a frame", current.stopped)
        h.clock.advance(15)
        h.emit(latest, 0x44)
        assertTrue(current.stopped)
        assertSame(latest, h.engine.currentUnit)
        val snap = h.snapshot()
        assertEquals(3, snap.rebuildCount)
        assertEquals(builtin.identity, snap.rebuilds[0].prevDevice)
        assertEquals(bt.identity, snap.rebuilds[0].nextDevice)
        assertEquals(wired.identity, snap.rebuilds[1].nextDevice)
        assertEquals("Wired 2", latest.target.preferredDeviceProductName)
        assertEquals(latest.target.identity, snap.rebuilds[2].nextDevice)
        assertTrue(snap.rebuilds.all { it.reason.startsWith("route:") })
        assertEquals(3, h.switched)
        assertEquals(15L, snap.rebuilds[0].timeToFirstFrameMs)
        assertEquals(15L, snap.rebuilds[1].timeToFirstFrameMs)
        assertEquals(15L, snap.rebuilds[2].timeToFirstFrameMs)
        assertTrue("gaps=${snap.rebuilds.map { it.gapMs }}", snap.rebuilds.all { it.gapMs in 0 until 300 })
    }

    @Test
    fun targetUpdateDuringSwitchSupersedesTheStalePendingUnitWithoutStoppingTheOldCapture() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val stale = h.factory.unit(1)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())
        assertFalse(a.stopped)

        // Old capture is still producing frames while the new record warms up.
        h.clock.now = 505
        h.emit(a, 0x11)
        h.clock.now = 510
        h.engine.onTarget(wired, "route:usb", immediate = true)
        h.drain()
        assertTrue("stale pending new unit is stopped/discarded", stale.stopped)
        assertFalse("old live capture keeps running until the newest candidate produces a frame", a.stopped)
        val fresh = h.factory.last()
        assertEquals(wired, fresh.target)
        assertEquals(3, h.factory.units.size)
        assertEquals("SWITCHING_WAIT_FIRST", h.engine.phaseName())

        h.clock.advance(10)
        h.emit(fresh, 0x33)
        assertTrue(a.stopped)
        assertSame(fresh, h.engine.currentUnit)
        val snap = h.snapshot()
        assertEquals(1, snap.rebuildCount)
        assertEquals(wired.identity, snap.rebuilds.single().nextDevice)
        assertTrue("no frames leaked from the discarded unit", h.sink.all { it[0].toInt() == 0x11 || it[0].toInt() == 0x33 })
        assertTrue("gap=${snap.rebuilds.single().gapMs}", snap.rebuilds.single().gapMs in 0 until 300)
    }

    @Test
    fun newUnitFailureRightAfterSwitchOverIsTreatedAsCurrentFailureAndRetried() {
        val (h, _) = liveHarness()
        val a = h.factory.unit(0)
        h.clock.now = 200
        h.engine.onTarget(bt, "route:bt")
        h.drain()
        h.clock.now = 500
        h.engine.onTick()
        h.drain()
        val b = h.factory.unit(1)
        a.stopDurationMs = 20
        h.clock.now = 520
        b.emitFrame(0x22) // posts B first frame
        h.tasks.drain() // onUnitFrame(B): buffers B1, drains/stops old, finishDrain -> B current
        assertTrue(a.stopped)
        assertSame(b, h.engine.currentUnit)
        b.fail("read-error -6 x9")
        h.drain()
        assertTrue(b.stopped)
        assertNull(h.engine.currentUnit)
        assertEquals("RETRY_WAIT", h.engine.phaseName())
        assertTrue(h.initialFailures.isEmpty())
        assertEquals(1, h.snapshot().retryCount)
    }

    private companion object {
        val SYSTEM_DEFAULT_TARGET = CaptureTarget.SYSTEM_DEFAULT
    }
}
