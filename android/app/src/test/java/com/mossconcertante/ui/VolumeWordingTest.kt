package com.mossconcertante.ui

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Route-dependent playback usage (loud-volume regression fix): headset routes use USAGE_MEDIA
 * whose volume is STREAM_MUSIC ("媒体音量"); the built-in speaker / earpiece keeps
 * USAGE_VOICE_COMMUNICATION whose volume is STREAM_VOICE_CALL ("通话音量"). User-facing text
 * must therefore name the stream that is actually controlled, and the runtime field name
 * `mediaVolume` stays for source/UI compatibility.
 */
class VolumeWordingTest {

    private fun source(relative: String): String {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, "src/main/java/com/mossconcertante/$relative")
            if (candidate.isFile) return candidate.readText()
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative")
    }

    @Test
    fun uiAndRuntimeWordingFollowsTheRouteDependentPlaybackUsage() {
        val app = source("ui/MossApp.kt")
        assertTrue("headset route label must name media volume", app.contains("媒体音量"))
        assertTrue("built-in route label must name call volume", app.contains("通话音量"))
        assertTrue("volume label must depend on the route-selected usage", app.contains("CallAudioPathPolicy.USAGE_MEDIA"))
        assertTrue("volume line uses the route-dependent label", app.contains("· \$volumeLabel \$volumeText"))
        assertTrue("OEM hint names both route-dependent volumes", app.contains("请同时确认对应音量不为 0"))

        val runtime = source("call/CallRuntime.kt")
        assertTrue(runtime.contains("请检查通话音量/媒体音量或其他占用音频的应用"))
        // Field name kept for compatibility, documented as route-dependent stream volume.
        assertTrue(runtime.contains("val mediaVolume: Int? = null"))
        assertTrue(runtime.contains("STREAM_VOICE_CALL"))
        assertTrue(runtime.contains("STREAM_MUSIC"))
        assertTrue(runtime.contains("The field name `mediaVolume` is kept"))
        assertTrue(runtime.contains("val playbackUsage: Int = 0"))
    }
}
