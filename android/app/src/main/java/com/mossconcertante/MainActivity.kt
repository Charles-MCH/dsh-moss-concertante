package com.mossconcertante

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.mossconcertante.service.CallService
import com.mossconcertante.ui.MossApp
import com.mossconcertante.ui.MossTheme

/**
 * Single-Activity Compose host.
 *
 * FLAG_SECURE keeps the token field, credential entry, transcripts and approval details out
 * of screenshots and the recents thumbnail. All network/audio work lives in CallService and
 * the process-wide AppContainer, so the call survives this Activity being stopped/backgrounded.
 *
 * Returning to the foreground asks the running call session to retry audio focus
 * (`ACTION_RESUME_PLAYBACK` → CallSession.resumePlayback): Android may have refused or
 * delayed the focus request while the app was not top-most; a lost/delayed focus then
 * recovers automatically once the visible Activity is back. No-op when no call runs.
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        setContent {
            MossTheme {
                MossApp()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        val container = (application as MossApplication).container
        if (!container.runtime.state.value.running) return
        try {
            startService(
                Intent(this, CallService::class.java).setAction(CallService.ACTION_RESUME_PLAYBACK),
            )
        } catch (_: Exception) {
            // Best-effort: the in-app "恢复播放" button remains available.
        }
    }
}
