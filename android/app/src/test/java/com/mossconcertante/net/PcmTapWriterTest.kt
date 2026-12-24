package com.mossconcertante.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files

/**
 * JVM tests for the opt-in local PCM tap: default-off, record format (capture timestamp +
 * capture index + seq + raw PCM), time/size rotation, total-size cap and clear.
 */
class PcmTapWriterTest {

    private class FakeClock(var now: Long = 1_000L)

    private fun pcm(seed: Int, size: Int = 640): ByteArray =
        ByteArray(size) { i -> ((seed * 17 + i) and 0xFF).toByte() }

    private fun newDir(): File = Files.createTempDirectory("moss-tap-test").toFile()

    private fun pcmFiles(dir: File): List<File> =
        dir.listFiles()?.filter { it.isFile && it.name.endsWith(".pcm") }?.sortedBy { it.name } ?: emptyList()

    private fun eventFiles(dir: File): List<File> =
        dir.listFiles()?.filter { it.isFile && it.name.endsWith(".events") }?.sortedBy { it.name } ?: emptyList()

    private fun totalBytes(dir: File): Long =
        dir.listFiles()?.filter { it.isFile && it.name.startsWith(PcmTapWriter.PREFIX) }?.sumOf { it.length() } ?: 0L

    private class Record(val tsMs: Long, val captureIndex: Long, val seq: Long, val pcm: ByteArray)

    private fun parseRecords(file: File): List<Record> {
        val all = file.readBytes()
        val out = ArrayList<Record>()
        var offset = 0
        while (offset < all.size) {
            val buf = ByteBuffer.wrap(all, offset, PcmTapWriter.HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
            val magic = ByteArray(4).also { buf.get(it) }
            assertTrue("magic MLP1", magic.contentEquals(PcmTapWriter.MAGIC))
            val ts = buf.long
            val idx = buf.long
            val seq = buf.long
            val len = buf.int
            offset += PcmTapWriter.HEADER_BYTES
            val pcm = all.copyOfRange(offset, offset + len)
            offset += len
            out.add(Record(ts, idx, seq, pcm))
        }
        assertEquals("records fill the file exactly", all.size, offset)
        return out
    }

    @Test
    fun tapIsDisabledByDefaultAndWritesNothingUntilExplicitlyEnabled() {
        val dir = newDir()
        val clock = FakeClock()
        val w = PcmTapWriter(dir, maxTotalBytes = 1_000_000L, segmentMs = 60_000L, maxSegmentBytes = 1_000_000L, clock = { clock.now })
        try {
            assertFalse("tap must default to disabled", w.enabled)
            assertFalse(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            w.offerEvent(clock.now, -1L, -1L, "should-not-be-written")
            assertTrue(w.flushBlocking())
            assertEquals(0, dir.listFiles()?.count { it.isFile && it.name.startsWith(PcmTapWriter.PREFIX) } ?: 0)
            val disabled = w.stats()
            assertEquals(0L, disabled.totalBytes)
            assertEquals(0L, disabled.framesWritten)
            assertEquals(0L, disabled.eventsWritten)
            assertFalse("no directory created while disabled", dir.exists() && dir.listFiles()?.isNotEmpty() == true)
            // Explicitly enabling is the only way to make it write.
            w.enabled = true
            assertTrue(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            assertTrue(w.flushBlocking())
            assertEquals(1, pcmFiles(dir).size)
            assertEquals(1L, w.stats().framesWritten)
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun recordsCarryCaptureTimestampIndexSeqAndRawPcmAndEventsAreTextOnly() {
        val dir = newDir()
        val clock = FakeClock(12_345L)
        val w = PcmTapWriter(dir, maxTotalBytes = 1_000_000L, segmentMs = 60_000L, maxSegmentBytes = 1_000_000L, clock = { clock.now })
        try {
            w.enabled = true
            w.offerEvent(clock.now, -1L, -1L, "conn:open gen=1 prerollFlushed=0")
            assertTrue(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            clock.now += 20L
            assertTrue(w.offerFrame(clock.now, 1L, 1L, pcm(1)))
            clock.now += 20L
            assertTrue(w.offerFrame(clock.now, 2L, -1L, pcm(2))) // e.g. preroll frame, no seq yet
            assertTrue(w.flushBlocking())

            val pcmFile = pcmFiles(dir).single()
            val records = parseRecords(pcmFile)
            assertEquals(3, records.size)
            assertEquals(12_345L, records[0].tsMs)
            assertEquals(0L, records[0].captureIndex)
            assertEquals(0L, records[0].seq)
            assertTrue(records[0].pcm.contentEquals(pcm(0)))
            assertEquals(12_365L, records[1].tsMs)
            assertEquals(1L, records[1].captureIndex)
            assertEquals(1L, records[1].seq)
            assertTrue(records[1].pcm.contentEquals(pcm(1)))
            assertEquals(12_385L, records[2].tsMs)
            assertEquals(2L, records[2].captureIndex)
            assertEquals(-1L, records[2].seq)
            assertTrue(records[2].pcm.contentEquals(pcm(2)))

            val eventsText = eventFiles(dir).single().readText()
            assertTrue(eventsText.contains("12345 idx=-1 seq=-1 conn:open gen=1 prerollFlushed=0"))
            // Events are text only: no PCM bytes are duplicated into the events file.
            assertFalse(eventsText.contains(pcm(0).toString(Charsets.ISO_8859_1)))
            val stats = w.stats()
            assertEquals(3L, stats.framesWritten)
            assertEquals(1L, stats.eventsWritten)
            assertEquals(3L * (PcmTapWriter.HEADER_BYTES + 640), stats.totalBytes - eventsText.toByteArray().size)
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun segmentsRotateByTimeAndOldestSegmentsAreDeletedToRespectTheTotalSizeCap() {
        val dir = newDir()
        val clock = FakeClock(1_000L)
        val w = PcmTapWriter(dir, maxTotalBytes = 1_000_000L, segmentMs = 100L, maxSegmentBytes = 1_000_000L, clock = { clock.now })
        try {
            w.enabled = true
            for (i in 0 until 10) {
                clock.now = 1_000L + i * 50L
                assertTrue(w.offerFrame(clock.now, i.toLong(), i.toLong(), pcm(i)))
            }
            assertTrue(w.flushBlocking())
            // Timestamps: 1000,1050 | 1100,1150 | 1200,1250 | 1300,1350 | 1400,1450
            assertEquals(5, pcmFiles(dir).size)
            assertEquals(5, eventFiles(dir).size)
            val first = parseRecords(pcmFiles(dir).first())
            assertEquals(1_000L, first[0].tsMs)
            assertEquals(1_050L, first[1].tsMs)
            assertTrue(w.clearBlocking())
            assertEquals(0, totalBytes(dir))

            // Total cap: 300 frames x 672 B = 201.6 KB offered with a 20 KB cap.
            val cappedDir = File(dir, "capped")
            val w2 = PcmTapWriter(cappedDir, maxTotalBytes = 20_000L, segmentMs = 60_000L, maxSegmentBytes = 10_000L, clock = { clock.now })
            try {
                w2.enabled = true
                for (i in 0 until 300) {
                    clock.now += 10L
                    assertTrue(w2.offerFrame(clock.now, i.toLong(), i.toLong(), pcm(i)))
                }
                assertTrue(w2.flushBlocking())
                val onDisk = totalBytes(cappedDir)
                assertTrue("total tap bytes on disk ($onDisk) must stay <= 20 KB cap", onDisk <= 20_000L)
                assertTrue("rotation happened", pcmFiles(cappedDir).size > 1)
                val stats = w2.stats()
                assertEquals("stats.totalBytes matches disk", onDisk, stats.totalBytes)
                assertEquals(300L, stats.framesWritten)
                assertEquals("no tap record was dropped in this run", 0L, stats.droppedRecords)
                // The newest records are retained (last captureIndex present in the newest pcm file).
                val newest = parseRecords(pcmFiles(cappedDir).last())
                assertEquals(299L, newest.last().captureIndex)
                // Oldest segments were deleted: captureIndex 0 is gone from disk.
                val allIndexes = pcmFiles(cappedDir).flatMap { parseRecords(it).map { r -> r.captureIndex } }
                assertFalse(allIndexes.contains(0L))
                assertTrue(allIndexes.isNotEmpty())
                // clear removes every tap file.
                assertTrue(w2.clearBlocking())
                assertEquals(0, totalBytes(cappedDir))
                assertEquals(0, w2.stats().fileCount)
                assertEquals(0L, w2.stats().totalBytes)
            } finally {
                w2.close()
            }
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun segmentsLeftByAPreviousProcessAreTrimmedToTheCapOnStartup() {
        val dir = newDir()
        dir.mkdirs()
        val names = listOf("uplink-0000000001000-0000", "uplink-0000000002000-0000", "uplink-0000000003000-0000")
        for (name in names) {
            File(dir, "$name.pcm").writeBytes(ByteArray(10_000) { 1 })
            File(dir, "$name.events").writeText("old\n")
        }
        val clock = FakeClock(5_000L)
        val w = PcmTapWriter(dir, maxTotalBytes = 20_000L, segmentMs = 60_000L, maxSegmentBytes = 1_000_000L, clock = { clock.now })
        try {
            val stats = w.stats()
            assertTrue("startup scan trims old segments to cap: ${stats.totalBytes}", stats.totalBytes <= 20_000L)
            assertTrue(totalBytes(dir) <= 20_000L)
            assertFalse("oldest segment deleted", File(dir, "${names[0]}.pcm").exists())
            // Enabling afterwards still works and stays under the cap.
            w.enabled = true
            assertTrue(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            assertTrue(w.flushBlocking())
            assertTrue(totalBytes(dir) <= 20_000L)
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun expiredTapAutoDisablesAndStillWritesTheOffEventBeforeStopping() {
        val dir = newDir()
        val clock = FakeClock(5_000L)
        val w = PcmTapWriter(
            dir,
            maxTotalBytes = 1_000_000L,
            segmentMs = 60_000L,
            maxSegmentBytes = 1_000_000L,
            clock = { clock.now },
        )
        try {
            var autoDisabled = 0
            w.onAutoDisable = { autoDisabled++ }
            w.expiresAtMs = clock.now + 100L // expires 100 ms after enabling
            w.enabled = true
            assertTrue(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            clock.now += 50L
            assertTrue(w.offerFrame(clock.now, 1L, 1L, pcm(1)))
            clock.now += 60L // now 110 ms after enabling -> expired
            assertFalse("expired tap refuses new frames", w.offerFrame(clock.now, 2L, 2L, pcm(2)))
            assertFalse("expired tap flips enabled off", w.enabled)
            assertEquals(1, autoDisabled)
            // Normal offerEvent is refused while disabled; no stray events may appear.
            w.offerEvent(clock.now, 3L, 3L, "must-not-be-written-after-expiry")
            assertTrue(w.flushBlocking())
            val eventsText = eventFiles(dir).single().readText()
            assertTrue("off event written with reason: $eventsText", eventsText.contains("tap:off expired"))
            assertFalse(eventsText.contains("must-not-be-written-after-expiry"))
            assertEquals(2L, w.stats().framesWritten)
            assertTrue(pcmFiles(dir).isNotEmpty())
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun offerEventAlwaysRecordsTheOffTransitionEvenWhenDisabledAfterQueuing() {
        val dir = newDir()
        val clock = FakeClock(9_000L)
        val w = PcmTapWriter(
            dir,
            maxTotalBytes = 1_000_000L,
            segmentMs = 60_000L,
            maxSegmentBytes = 1_000_000L,
            clock = { clock.now },
        )
        try {
            w.enabled = true
            assertTrue(w.offerFrame(clock.now, 0L, 0L, pcm(0)))
            // L1 ordering: the off event is queued BEFORE enabled is flipped to false.
            w.offerEventAlways(clock.now, -1L, -1L, "tap:off")
            w.enabled = false
            // After disabling, normal offerEvent is refused (the old code lost the off event).
            w.offerEvent(clock.now, -1L, -1L, "must-not-be-written-while-off")
            assertTrue(w.flushBlocking())
            val eventsText = eventFiles(dir).single().readText()
            assertTrue("off transition is present: $eventsText", eventsText.contains("tap:off"))
            assertFalse(eventsText.contains("must-not-be-written-while-off"))
            assertTrue(w.stats().eventsWritten >= 1L)
        } finally {
            w.close()
            dir.deleteRecursively()
        }
    }
}
