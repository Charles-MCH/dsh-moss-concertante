package com.mossconcertante.net

import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.util.ArrayDeque
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Local-only uplink PCM tap (explicit opt-in; default disabled).
 *
 * The user agreed to keep raw captured uplink PCM **only as local files** during the
 * investigation: never uploaded, never written to logcat, cleared by the "清除 tap 文件" action.
 * Nothing here logs PCM or tokens.
 *
 * File format (`filesDir/uplink-tap/uplink-<segmentStartMs>-<counter>.pcm`), big-endian records:
 * ```
 * offset size field
 * 0      4    magic "MLP1"
 * 4      8    captureTsMs   wall-clock time of enqueueAudioFrame (ms since epoch)
 * 12     8    captureIndex  monotonic capture counter (0,1,2,...) across the whole session
 * 20     8    seq           seq allocated at capture time, or -1 when captured while not ready
 * 28     4    pcmLen        bytes of PCM16LE that follow
 * 32     n    pcm           raw PCM16LE mono 16 kHz (typically 640 bytes = 20 ms)
 * ```
 * A parallel `uplink-<segmentStartMs>-<counter>.events` text file records only *events* (no
 * audio): every drop with its `captureIndex`/`seq`/reason and connection open/lost/reconnect
 * transitions. Frames without a drop event were either sent or were still queued when capture
 * stopped. Together with `UplinkStats` this lets an investigator align a truncated transcript
 * segment with the exact captured PCM that never reached the gateway.
 *
 * Bounding: segments rotate every [segmentMs] ms or when [maxSegmentBytes] is reached, and the
 * total size of all tap files in [dir] is kept at or below [maxTotalBytes] (oldest segments are
 * deleted first). Writes happen on a dedicated low-priority daemon thread fed by a bounded queue;
 * [offerFrame]/[offerEvent] never block the capture or sender thread. When the queue is full the
 * tap drops that file record (counted in `droppedRecords`) — the uplink itself is unaffected.
 */
interface PcmTap {
    val enabled: Boolean

    /** Offers one captured frame; returns false when disabled or the tap queue is full. */
    fun offerFrame(captureTsMs: Long, captureIndex: Long, seq: Long, pcm: ByteArray): Boolean

    /** Offers one textual event line (no audio content). */
    fun offerEvent(tsMs: Long, captureIndex: Long, seq: Long, event: String)
}

/** Snapshot of tap state for the UI (counts and file size only). */
data class TapWriterStats(
    val fileCount: Int = 0,
    val totalBytes: Long = 0L,
    val framesWritten: Long = 0L,
    val eventsWritten: Long = 0L,
    val droppedRecords: Long = 0L,
)

class PcmTapWriter(
    private val dir: File,
    private val maxTotalBytes: Long = DEFAULT_MAX_TOTAL_BYTES,
    private val segmentMs: Long = DEFAULT_SEGMENT_MS,
    private val maxSegmentBytes: Long = DEFAULT_MAX_SEGMENT_BYTES,
    private val clock: () -> Long = { System.currentTimeMillis() },
    queueCapacity: Int = 1_024,
) : PcmTap, AutoCloseable {

    @Volatile
    override var enabled: Boolean = false

    /**
     * Wall-clock instant (ms) at which the opt-in tap auto-disables (L1: raw PCM must not stay
     * enabled forever). `Long.MAX_VALUE` = no expiry. Checked on every offer and by the UI
     * through [enforceExpiry]; the off event is still written.
     */
    @Volatile
    var expiresAtMs: Long = Long.MAX_VALUE

    /** Invoked after auto-disable (e.g. to persist the disabled state). Must not throw. */
    @Volatile
    var onAutoDisable: (() -> Unit)? = null

    private sealed interface Command {
        class Frame(val tsMs: Long, val captureIndex: Long, val seq: Long, val pcm: ByteArray) : Command
        class Event(val tsMs: Long, val captureIndex: Long, val seq: Long, val text: String) : Command
        class Flush(val done: CountDownLatch) : Command
        class Clear(val done: CountDownLatch) : Command
        object Close : Command
    }

    private class SegmentFiles(val pcm: File, val events: File, var size: Long)

    private val queue = ArrayBlockingQueue<Command>(queueCapacity.coerceAtLeast(16))
    private val droppedRecords = AtomicLong(0L)
    private val framesWritten = AtomicLong(0L)
    private val eventsWritten = AtomicLong(0L)

    @Volatile private var fileCount = 0
    @Volatile private var totalBytes = 0L
    @Volatile private var running = true

    // ---- writer-thread-only state ----
    private val closedSegments = ArrayDeque<SegmentFiles>()
    private var pcmOut: FileOutputStream? = null
    private var eventsOut: FileOutputStream? = null
    private var currentPcm: File? = null
    private var currentEvents: File? = null
    private var currentSize = 0L
    private var currentStartMs = 0L
    private var segmentCounter = 0

    init {
        // Pick up segments left by a previous process so the total-size cap holds across restarts.
        scanExisting()
    }

    private val worker: Thread = Thread({ runLoop() }, "moss-uplink-tap").apply {
        isDaemon = true
        start()
    }

    override fun offerFrame(captureTsMs: Long, captureIndex: Long, seq: Long, pcm: ByteArray): Boolean {
        if (!enabled || !running) return false
        if (enforceExpiry()) return false
        val copy = pcm.copyOf()
        val ok = queue.offer(Command.Frame(captureTsMs, captureIndex, seq, copy))
        if (!ok) droppedRecords.incrementAndGet()
        return ok
    }

    override fun offerEvent(tsMs: Long, captureIndex: Long, seq: Long, event: String) {
        if (!enabled || !running) return
        if (enforceExpiry()) return
        val ok = queue.offer(Command.Event(tsMs, captureIndex, seq, event))
        if (!ok) droppedRecords.incrementAndGet()
    }

    /**
     * Queues a lifecycle event (`tap:on`, `tap:off`, `tap:off expired`) even when the tap is
     * being switched off right now. The writer thread writes queued events regardless of
     * [enabled], so the `.events` file always records the off transition.
     */
    fun offerEventAlways(tsMs: Long, captureIndex: Long, seq: Long, event: String) {
        if (!running) return
        val ok = queue.offer(Command.Event(tsMs, captureIndex, seq, event))
        if (!ok) droppedRecords.incrementAndGet()
    }

    /**
     * Auto-disables the tap when [expiresAtMs] has passed: writes `tap:off expired`, flips
     * [enabled] to false and runs [onAutoDisable]. Returns true when it expired (the caller
     * must not write the frame/event).
     */
    fun enforceExpiry(nowMs: Long = clock()): Boolean {
        if (!enabled || nowMs < expiresAtMs) return false
        offerEventAlways(nowMs, -1L, -1L, "tap:off expired")
        enabled = false
        try {
            onAutoDisable?.invoke()
        } catch (_: Throwable) {
            // Persistence must never break the tap writer / capture path.
        }
        return true
    }

    /** Waits until all previously offered frames/events have been written (tests / diagnostics). */
    fun flushBlocking(timeoutMs: Long = 2_000L): Boolean {
        if (!running) return false
        val latch = CountDownLatch(1)
        try {
            // put (not offer): the flush/clear barrier must be enqueued even when the tap queue is full.
            queue.put(Command.Flush(latch))
            return latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return false
        }
    }

    /** Deletes every tap file in [dir] (crosses the writer thread so no write races the delete). */
    fun clearBlocking(timeoutMs: Long = 3_000L): Boolean {
        if (!running) return false
        val latch = CountDownLatch(1)
        try {
            queue.put(Command.Clear(latch))
            return latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return false
        }
    }

    /** Stops the writer thread after draining already-queued frames/events. */
    override fun close() {
        if (!running) return
        try {
            queue.put(Command.Close)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        try {
            worker.join(2_000L)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    fun stats(): TapWriterStats = TapWriterStats(
        fileCount = fileCount,
        totalBytes = totalBytes,
        framesWritten = framesWritten.get(),
        eventsWritten = eventsWritten.get(),
        droppedRecords = droppedRecords.get(),
    )

    // ------------------------------------------------------------------------------------
    // Writer thread
    // ------------------------------------------------------------------------------------

    private fun runLoop() {
        try {
            while (true) {
                val cmd = queue.poll(250, TimeUnit.MILLISECONDS) ?: continue
                when (cmd) {
                    is Command.Frame -> writeFrame(cmd)
                    is Command.Event -> writeEvent(cmd)
                    is Command.Flush -> cmd.done.countDown()
                    is Command.Clear -> {
                        doClear()
                        cmd.done.countDown()
                    }
                    Command.Close -> {
                        closeCurrentStreamsIntoClosed()
                        return
                    }
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            try {
                closeStreamsOnly()
            } catch (_: Throwable) {
                // ignore
            }
            running = false
        }
    }

    private fun scanExisting() {
        val files = dir.listFiles() ?: return
        val pcmFiles = files.filter { it.isFile && it.name.startsWith(PREFIX) && it.name.endsWith(".pcm") }
        val eventsByBase = files.filter { it.isFile && it.name.startsWith(PREFIX) && it.name.endsWith(".events") }
            .associateBy { it.name.removeSuffix(".events") }
        val pcmBases = pcmFiles.map { it.name.removeSuffix(".pcm") }.toSet()
        // Orphan events files (no matching pcm) are leftovers: delete them.
        for ((base, ev) in eventsByBase) {
            if (base !in pcmBases) {
                try {
                    ev.delete()
                } catch (_: Throwable) {
                    // ignore
                }
            }
        }
        var total = 0L
        var count = 0
        for (pcm in pcmFiles.sortedBy { it.name }) {
            val base = pcm.name.removeSuffix(".pcm")
            val events = eventsByBase[base] ?: File(dir, "$base.events")
            val size = pcm.length() + (if (events.isFile) events.length() else 0L)
            closedSegments.addLast(SegmentFiles(pcm, events, size))
            total += size
            count += 2
        }
        // Enforce the cap across restarts: drop oldest segments first.
        while (total > maxTotalBytes && closedSegments.isNotEmpty()) {
            val seg = closedSegments.removeFirst()
            total -= seg.size
            count -= deleteSegment(seg)
        }
        totalBytes = total
        fileCount = count
    }

    private fun deleteSegment(seg: SegmentFiles): Int {
        var removed = 0
        try {
            if (seg.pcm.delete()) removed++
        } catch (_: Throwable) {
            // ignore
        }
        try {
            if (seg.events.exists() && seg.events.delete()) removed++
        } catch (_: Throwable) {
            // ignore
        }
        return removed
    }

    /** Opens the first/next segment when needed; returns false when the directory is unusable. */
    private fun prepareForWrite(nowMs: Long, incomingBytes: Long): Boolean {
        if (!dir.isDirectory && !dir.mkdirs()) return false
        val needNew = pcmOut == null ||
            nowMs - currentStartMs >= segmentMs ||
            (currentSize > 0L && currentSize + incomingBytes > maxSegmentBytes)
        if (needNew) openNewSegment(nowMs, incomingBytes)
        return pcmOut != null
    }

    private fun openNewSegment(nowMs: Long, incomingBytes: Long) {
        closeCurrentStreamsIntoClosed()
        chooseNewNames(nowMs)
        pcmOut = FileOutputStream(currentPcm!!, true)
        eventsOut = FileOutputStream(currentEvents!!, true)
        currentSize = 0L
        currentStartMs = nowMs
        fileCount = closedSegments.size * 2 + 2
        // Make room before writing the new record (deletes oldest closed segments first).
        while (totalBytes + incomingBytes > maxTotalBytes && closedSegments.isNotEmpty()) {
            val seg = closedSegments.removeFirst()
            totalBytes -= seg.size
            fileCount = (fileCount - deleteSegment(seg)).coerceAtLeast(0)
        }
    }

    private fun chooseNewNames(nowMs: Long) {
        while (true) {
            val name = "%s%013d-%04d".format(PREFIX, nowMs, segmentCounter++)
            val pcm = File(dir, "$name.pcm")
            val events = File(dir, "$name.events")
            if (!pcm.exists() && !events.exists()) {
                currentPcm = pcm
                currentEvents = events
                return
            }
        }
    }

    private fun closeCurrentStreamsIntoClosed() {
        closeStreamsOnly()
        val pcm = currentPcm
        val events = currentEvents
        if (pcm != null && events != null) {
            closedSegments.addLast(SegmentFiles(pcm, events, currentSize))
        }
        currentPcm = null
        currentEvents = null
        currentSize = 0L
    }

    private fun closeStreamsOnly() {
        try {
            pcmOut?.flush()
            pcmOut?.close()
        } catch (_: Throwable) {
            // ignore
        }
        try {
            eventsOut?.flush()
            eventsOut?.close()
        } catch (_: Throwable) {
            // ignore
        }
        pcmOut = null
        eventsOut = null
    }

    private fun enforceTotalCapAfterWrite() {
        while (totalBytes > maxTotalBytes && closedSegments.isNotEmpty()) {
            val seg = closedSegments.removeFirst()
            totalBytes -= seg.size
            fileCount = (fileCount - deleteSegment(seg)).coerceAtLeast(0)
        }
    }

    private fun writeFrame(f: Command.Frame) {
        val recordBytes = HEADER_BYTES + f.pcm.size
        if (recordBytes > maxTotalBytes) {
            droppedRecords.incrementAndGet()
            return
        }
        if (!prepareForWrite(f.tsMs, recordBytes.toLong())) {
            droppedRecords.incrementAndGet()
            return
        }
        val out = pcmOut ?: run {
            droppedRecords.incrementAndGet()
            return
        }
        try {
            val header = ByteBuffer.allocate(HEADER_BYTES)
                .put(MAGIC)
                .putLong(f.tsMs)
                .putLong(f.captureIndex)
                .putLong(f.seq)
                .putInt(f.pcm.size)
                .array()
            out.write(header)
            out.write(f.pcm)
            out.flush()
            currentSize += recordBytes
            totalBytes += recordBytes
            framesWritten.incrementAndGet()
            enforceTotalCapAfterWrite()
        } catch (_: Throwable) {
            droppedRecords.incrementAndGet()
        }
    }

    private fun writeEvent(e: Command.Event) {
        val bytes = "${e.tsMs} idx=${e.captureIndex} seq=${e.seq} ${e.text}\n".toByteArray(Charsets.UTF_8)
        if (!prepareForWrite(e.tsMs, bytes.size.toLong())) return
        val out = eventsOut ?: return
        try {
            out.write(bytes)
            out.flush()
            currentSize += bytes.size
            totalBytes += bytes.size
            eventsWritten.incrementAndGet()
            enforceTotalCapAfterWrite()
        } catch (_: Throwable) {
            droppedRecords.incrementAndGet()
        }
    }

    private fun doClear() {
        closeStreamsOnly()
        closedSegments.clear()
        try {
            dir.listFiles()?.forEach { f ->
                if (f.isFile && f.name.startsWith(PREFIX)) {
                    try {
                        f.delete()
                    } catch (_: Throwable) {
                        // ignore
                    }
                }
            }
        } catch (_: Throwable) {
            // ignore
        }
        currentPcm = null
        currentEvents = null
        currentSize = 0L
        totalBytes = 0L
        fileCount = 0
    }

    companion object {
        const val DEFAULT_MAX_TOTAL_BYTES = 50L * 1024L * 1024L
        const val DEFAULT_SEGMENT_MS = 60_000L
        const val DEFAULT_MAX_SEGMENT_BYTES = 6L * 1024L * 1024L
        const val PREFIX = "uplink-"
        const val HEADER_BYTES = 32
        val MAGIC: ByteArray = byteArrayOf('M'.code.toByte(), 'L'.code.toByte(), 'P'.code.toByte(), '1'.code.toByte())
    }
}
