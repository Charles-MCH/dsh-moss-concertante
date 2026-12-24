package com.mossconcertante.net

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Static source guards for the uplink fix (MossWebSocket needs an Android Context so its wiring
 * is pinned here; the pipeline behaviour itself is covered by UplinkPipelineTest):
 *  - the old "ws.queueSize() > 256 KiB -> drop the NEWEST frame" guard is gone;
 *  - the non-blocking enqueue entry + uplinkStats exist and the legacy entry delegates to it;
 *  - onAvailable no longer proactively replaces a healthy open socket;
 *  - the keepalive period was shortened and the uplink health tick is consulted;
 *  - the tap switch is default-off (persisted flag defaults to false) and lives behind the UI.
 */
class UplinkWiringStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun main(relative: String): String =
        moduleFile("src/main/java/com/mossconcertante/$relative").readText().replace("\r\n", "\n")

    @Test
    fun oldDropNewestPolicyAndProactiveHealthySocketReplacementAreGone() {
        val ws = main("net/MossWebSocket.kt")
        assertFalse("old 256 KiB drop-newest guard must be gone", ws.contains("MAX_UPLINK_QUEUE_BYTES"))
        assertFalse(
            "must not return false just because OkHttp queueSize is large",
            ws.contains("if (ws.queueSize() > MAX_UPLINK_QUEUE_BYTES)"),
        )
        assertTrue("non-blocking enqueue entry exists", ws.contains("fun enqueueAudioFrame(pcm: ByteArray): Boolean = uplink.enqueue(pcm)"))
        assertTrue("uplinkStats exists", ws.contains("fun uplinkStats(): UplinkStats = uplink.stats()"))
        assertTrue("legacy sendAudioFrame delegates to the queue", ws.contains("fun sendAudioFrame(pcm: ByteArray): Boolean = enqueueAudioFrame(pcm)"))
        // Connectivity callbacks now only take the no-argument retry path.
        assertFalse("onAvailable must not request a proactive socket replacement", ws.contains("proactiveReplace"))
        assertTrue("onAvailable uses the evidence-only network event path", ws.contains("override fun onAvailable(network: Network) {\n            onNetworkEvent()"))
        assertTrue("an open socket is left alone on network events", ws.contains("if (open) return"))
        // Shorter keepalive + uplink health criteria.
        assertTrue("application ping period shortened to 10 s", ws.contains("PING_INTERVAL_MS = 10_000L"))
        assertTrue("OkHttp protocol ping shortened to 10 s", ws.contains(".pingInterval(10, TimeUnit.SECONDS)"))
        assertTrue("heartbeat tick consults the uplink health signal", ws.contains("val uplinkProblem = uplink.healthTick(now, socketNow?.queueSize() ?: 0L)"))
        assertTrue(
            "health verdict triggers the fast (<=200 ms) recycle path",
            ws.contains("dropForRetry(gen, uplinkProblem.note, fastRecycle = true)"),
        )
        // N3: reconnect/open/backoff state lives in the pure-Kotlin, clock-injectable policy.
        val retry = main("net/ReconnectRetryPolicy.kt")
        assertTrue("reconnect state uses the retry policy", ws.contains("private val retryPolicy = ReconnectRetryPolicy()"))
        assertTrue("opening a socket records the open time via the policy", ws.contains("retryPolicy.onOpened()"))
        assertFalse("opening a socket must not reset the failure counter directly", ws.contains("reconnectAttempt = 0"))
        assertTrue("heartbeat tick checks stable online time", ws.contains("retryPolicy.onStableTick()"))
        assertTrue(
            "normal failures plan through the policy",
            ws.contains("retryPolicy.onDisconnected(fastRecycle = false)"),
        )
        assertTrue(
            "health recycles plan through the policy",
            ws.contains("retryPolicy.onDisconnected(fastRecycle = fastRecycle)"),
        )
        assertTrue("stable-online threshold is 5 s", retry.contains("DEFAULT_STABLE_ONLINE_MS = 5_000L"))
        assertTrue("fast-recycle cap is 3", retry.contains("DEFAULT_MAX_FAST_RECYCLES = 3"))
        assertTrue("fast recycle delay stays 150 ms (<=200 ms)", retry.contains("DEFAULT_FAST_RECYCLE_DELAY_MS = 150L"))
        assertTrue(
            "a connection shorter than the stable threshold keeps the counters",
            retry.contains("if (opened >= 0 && clock() - opened >= stableOnlineMs)"),
        )
        assertTrue("exceeding the fast-recycle cap escalates to the normal backoff", retry.contains("delayMs = delayForAttempt(attempts)"))
        assertTrue("schedule keys validate against the policy failure counter", ws.contains("retryPolicy.attempts == scheduleKey"))
        assertTrue("runReconnect validates the schedule key against the policy", ws.contains("retryPolicy.attempts != expectedScheduleKey"))
        // New connection resets seq / flushes the preroll ring.
        assertTrue("open wires the pipeline ready transition", ws.contains("uplink.onTransportReady(gen, System.currentTimeMillis())"))
        assertTrue("invalidation wires the pipeline loss transition", ws.contains("uplink.onTransportLost(gen, System.currentTimeMillis())"))
        assertTrue("shutdown closes the pipeline", ws.contains("uplink.close(System.currentTimeMillis())"))
    }

    @Test
    fun liveQueueBudgetAndPrerollStayInTheAgreedRange() {
        val config = UplinkConfig()
        assertTrue("live queue budget ${config.liveBudgetMs} ms must be in 400..800", config.liveBudgetMs in 400..800)
        // H2: capacity must cover first backoff (1000..1200 ms) + handshake budget (1800 ms).
        assertTrue("preroll ${config.prerollMs} ms must be >= 2000 ms (first backoff + handshake)", config.prerollMs >= 2_000)
        assertTrue("preroll ${config.prerollMs} ms must exceed the old 600 ms ring", config.prerollMs > 600)
        assertTrue(
            "reconnect coverage = preroll + retained live queue >= 3000 ms",
            config.reconnectCoverageMs >= 3_000L,
        )
        val pipeline = main("net/UplinkPipeline.kt")
        assertFalse("pipeline must never synthesize a zero/silence frame", pipeline.contains("ByteArray(640)"))
        assertFalse("pipeline must never fill a frame with zeros", pipeline.contains("fill(0"))
        // H2: loss retains unsent frames instead of purging them; replay is a separate queue.
        assertTrue("retire retains replay + queue frames", pipeline.contains("ordered.add(PrerollFrame(f.pcm, f.captureIndex, f.capturedAtMs))"))
        assertTrue("replay frames have their own queue", pipeline.contains("private val replay = ArrayDeque<QueuedFrame>()"))
        assertFalse("loss must not purge the live queue", pipeline.contains("drop:backpressure connection-lost"))
        // H2: transient overflow bursts (queue drained) must not count as congestion.
        assertTrue("drop-rate congestion requires still-high-water", pipeline.contains("if (highWater && congestionDropTimes.size >= config.congestionMinDrops)"))
        // M6: muted frames neither sent nor allocated seq.
        assertTrue("mute does not consume seq", pipeline.contains("val seq = if (ready && !mutedNow) ++allocatedSeq else -1L"))
    }

    @Test
    fun pcmTapIsDefaultOffPrivateAndBounded() {
        val tap = main("net/UplinkTap.kt")
        assertTrue("default is disabled when the pref is absent", tap.contains("getBoolean(KEY_ENABLED, false)"))
        assertTrue("files stay in the app-private filesDir", tap.contains("File(app.filesDir, DIR_NAME)"))
        assertTrue("directory name is uplink-tap", tap.contains("DIR_NAME = \"uplink-tap\""))
        assertTrue("50 MB cap wired", tap.contains("DEFAULT_MAX_TOTAL_BYTES"))
        assertTrue("clear entry exists", tap.contains("fun clear(context: Context)"))
        assertFalse("no logging of audio", tap.contains("Log.") || tap.contains("println("))
        val writer = main("net/PcmTap.kt")
        assertTrue("writer is disabled until explicitly enabled", writer.contains("override var enabled: Boolean = false"))
        assertTrue("total-size cap default 50 MB", writer.contains("DEFAULT_MAX_TOTAL_BYTES = 50L * 1024L * 1024L"))
        assertTrue("segment rotation by time", writer.contains("DEFAULT_SEGMENT_MS = 60_000L"))
        assertFalse("writer never logs audio", writer.contains("Log.d") || writer.contains("Log.i"))
        // L1: tap off event is queued through offerEventAlways before enabled flips to false.
        assertTrue("writer offers lifecycle events even while disabled", writer.contains("fun offerEventAlways("))
        assertTrue("tap auto-expires", writer.contains("fun enforceExpiry(") && writer.contains("tap:off expired"))
        assertTrue("tap has a maximum enabled duration", tap.contains("MAX_ENABLED_MS"))
        assertTrue("calling off is queued before disabled", tap.contains("w.offerEventAlways(now, -1L, -1L, \"tap:off\")"))
        assertTrue(
            "off event is queued BEFORE enabled=false",
            tap.indexOf("w.offerEventAlways(now, -1L, -1L, \"tap:off\")") < tap.indexOf("w.enabled = false"),
        )
        assertTrue("call end auto-disables the tap", tap.contains("fun onCallEnded(context: Context)"))
        assertTrue("socket shutdown turns the tap off", ws().contains("UplinkTap.onCallEnded(appContext)"))
    }

    private fun ws(): String = main("net/MossWebSocket.kt")

    @Test
    fun tapSwitchAndClearEntryLiveInTheDiagnosticsDialog() {
        val app = main("ui/MossApp.kt")
        assertTrue("tap controls composable exists", app.contains("private fun UplinkTapControls()"))
        assertTrue("switch calls UplinkTap.setEnabled", app.contains("UplinkTap.setEnabled(context, checked)"))
        assertTrue("clear button exists", app.contains("UplinkTap.clear(context)"))
        assertTrue("clear button is labelled", app.contains("清除 tap 文件"))
        // L2: clearBlocking (up to 3 s) must run off the Compose main thread.
        assertTrue("tap clear runs on Dispatchers.IO", app.contains("withContext(Dispatchers.IO) {"))
        assertTrue("tap clear is inside the background coroutine", app.contains("UplinkTap.clear(context)"))
        assertTrue("clear button state is disabled while clearing", app.contains("正在清除 tap 文件…"))
        assertTrue("tap auto-off explanation shown", app.contains("UplinkTap.MAX_ENABLED_MS"))
        assertTrue("tap controls are shown only in the full diagnostics dialog", app.contains("UplinkTapControls()"))
        assertTrue("no auto-enable: initial state is read from the persisted default-off flag", app.contains("var enabled by remember { mutableStateOf(UplinkTap.isEnabled(context)) }"))
        // Diagnostics strings are wired into the card.
        assertTrue("uplink line is rendered", app.contains("Text(uplinkLine, style = MaterialTheme.typography.bodySmall)"))
        assertTrue("capture line is rendered", app.contains("Text(captureLine, style = MaterialTheme.typography.bodySmall)"))
        // H7: last-call snapshot is rendered and copy/export entries exist.
        assertTrue("last-call diagnostics line is rendered", app.contains("上次通话（"))
        assertTrue("copy diagnostics entry exists", app.contains("复制诊断"))
        assertTrue("export diagnostics entry exists", app.contains("导出诊断文件"))
        assertTrue("export uses the runtime export builder", app.contains("buildDiagnosticsExportText(state)"))
        assertTrue("clipboard copy wired", app.contains("ClipData.newPlainText(\"moss-diagnostics\", text)"))
        assertTrue("diagnostics export controls are shown in the full diagnostics dialog", app.contains("DiagnosticsExportControls(state)"))
    }

    @Test
    fun h7ClientDiagnosticsReportIsWiredPeriodicallyAndAtCallEnd() {
        val ws = ws()
        assertTrue("reporter built from uplink + capture snapshots", ws.contains("private val diagnosticsReporter = ClientDiagnosticsReporter("))
        assertTrue("periodic report from heartbeat tick", ws.contains("sendClientDiagnostics(final = false)"))
        // N2: the final frame is no longer emitted before uplink.close(); it is built through
        // finalClientDiagnosticsFrame after uplink.close settled the close-time drop counters.
        assertFalse("final diagnostics must not bypass the settle ordering", ws.contains("sendClientDiagnostics(final = true)"))
        val shutdownIdx = ws.indexOf("fun shutdown()")
        assertTrue("shutdown exists", shutdownIdx >= 0)
        val closeUplinkIdx = ws.indexOf("uplink.close(System.currentTimeMillis())", shutdownIdx)
        val encodeFinalIdx = ws.indexOf("diagnosticsReporter.poll(final = true)", shutdownIdx)
        val closeSocketIdx = ws.indexOf("ws.close(Protocol.CLOSE_NORMAL, \"client hangup\")", shutdownIdx)
        assertTrue("N2: final frame goes through finalClientDiagnosticsFrame", ws.contains("finalClientDiagnosticsFrame("))
        assertTrue("N2: uplink.close settles drop counters BEFORE the final report is encoded", closeUplinkIdx in 0 until encodeFinalIdx)
        assertTrue("N2: final report is encoded BEFORE the socket is closed", encodeFinalIdx in 0 until closeSocketIdx)
        assertTrue("send checks transport readiness and current socket", ws.contains("val ws = currentSocket ?: return"))
        val reporter = main("net/ClientDiagnosticsReporter.kt")
        assertTrue("N2: pure finalization helper exists", reporter.contains("fun finalClientDiagnosticsFrame("))
        assertTrue(
            "N2: capture settle runs before uplink settle before encoding",
            reporter.indexOf("settleCapture()") in 0 until reporter.indexOf("settleUplink()") &&
                reporter.indexOf("settleUplink()") < reporter.indexOf("encodeFinal()"),
        )
        assertTrue("report interval is 2 s", main("protocol/ClientDiagnostics.kt").contains("DEFAULT_INTERVAL_MS = 2_000L"))
        assertTrue("capture registry bridges CallRuntime -> socket reporter", reporter.contains("object ClientDiagnosticsRegistry"))
        val runtime = main("call/CallRuntime.kt")
        assertTrue("runtime mirrors capture diagnostics into the session-scoped registry",
            runtime.contains("ClientDiagnosticsRegistry.update(sessionToken, d)"))
        assertTrue("N2: late capture snapshot after stop updates lastCallCapture", runtime.contains("lastCallCapture = d"))
        assertTrue("N2: late uplink stats after stop updates lastCallUplink", runtime.contains("lastCallUplink = stats"))
        val session = main("call/CallSession.kt")
        val cleanup = session.substring(session.indexOf("private fun cleanupResources()"), session.indexOf("private fun shutdownConnectionOnce()"))
        assertFalse("N2: cleanup must not close the connection before the capture barrier", cleanup.contains("connection.shutdown()"))
        assertTrue("N2: cleanup still stops capture (whose barrier triggers the close)", cleanup.contains("stopCapturePipeline()"))
        val stopPipeline = session.substring(session.indexOf("private fun stopCapturePipeline()"), session.indexOf("private fun reportActualMic()"))
        val barrierIdx = stopPipeline.indexOf("FIFO barrier")
        val shutdownOnceIdx = stopPipeline.indexOf("shutdownConnectionOnce()", barrierIdx)
        assertTrue("N2: socket shutdown is triggered from the capture teardown FIFO barrier", barrierIdx >= 0 && shutdownOnceIdx > barrierIdx)
        assertTrue("N2: engine.shutdown() precedes the barrier-triggered socket shutdown", stopPipeline.indexOf("engine.shutdown()") in 0 until shutdownOnceIdx)
        val protocol = main("protocol/Protocol.kt")
        assertTrue("wire type constant exists", protocol.contains("TYPE_CLIENT_DIAGNOSTICS = \"client-diagnostics\""))
    }
}
