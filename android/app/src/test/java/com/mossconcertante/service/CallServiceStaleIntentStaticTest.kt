package com.mossconcertante.service

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Hardening (fix-uplink-review): a stale notification PendingIntent (SET_MUTE / INTERRUPT /
 * RESUME_PLAYBACK) that arrives when no CallSession exists must stop the session-less service
 * instead of leaving an empty foreground-service alive.
 */
class CallServiceStaleIntentStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun source(relative: String): String =
        moduleFile("src/main/java/com/mossconcertante/$relative").readText().replace("\r\n", "\n")

    private fun section(source: String, startMarker: String, endMarker: String): String {
        val start = source.indexOf(startMarker)
        assertTrue("missing marker: $startMarker", start >= 0)
        val end = source.indexOf(endMarker, start + startMarker.length)
        assertTrue("missing end marker: $endMarker after $startMarker", end > start)
        return source.substring(start, end)
    }

    @Test
    fun staleSessionlessActionIntentsStopTheService() {
        val service = source("service/CallService.kt")
        val onStart = section(service, "override fun onStartCommand(", "private fun startCall()")
        for (action in listOf("ACTION_SET_MUTE", "ACTION_INTERRUPT", "ACTION_RESUME_PLAYBACK")) {
            val pattern = Regex(
                Regex.escape(action) + "\\s*->\\s*\\{(?s:.*?)else\\s*\\{[^}]*stopSelf\\(\\)",
            )
            assertTrue("$action must call stopSelf() when session == null", pattern.containsMatchIn(onStart))
        }
        val interrupt = section(onStart, "ACTION_INTERRUPT ->", "ACTION_RESUME_PLAYBACK ->")
        assertTrue("interrupt with no session stops the service", interrupt.contains("stopSelf()"))
        val resume = section(onStart, "ACTION_RESUME_PLAYBACK ->", "null ->")
        assertTrue("resume with no session stops the service", resume.contains("stopSelf()"))
    }
}
