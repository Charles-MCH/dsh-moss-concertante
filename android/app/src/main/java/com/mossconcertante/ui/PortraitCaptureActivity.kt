package com.mossconcertante.ui

import android.content.pm.ActivityInfo
import android.os.Bundle
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView
import com.mossconcertante.R

/**
 * Portrait QR scanner with an explicit way out.
 *
 * The stock ZXing [CaptureActivity] is declared `sensorLandscape` in the library manifest and
 * ships no back/cancel control, so pairing on a phone forced the user to rotate the device and
 * had no visible exit. This subclass keeps everything CaptureActivity does (intent extras,
 * camera permission, decode loop, result intent) and only swaps the content view for a portrait
 * layout with a top bar: "返回" and "取消" both finish with RESULT_CANCELED, which
 * [rememberPairingScanner] treats as "no scan" (the clipboard / manual fallback stays available).
 *
 * A successful scan is returned by the library's CaptureManager exactly as before, so the
 * pairing JSON still reaches `PairingPayload.parse` in [rememberPairingScanner].
 */
class PortraitCaptureActivity : CaptureActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Portrait no matter what the caller passed for ORIENTATION_LOCKED: the library's
        // CaptureManager.lockOrientation() would otherwise follow the current display rotation.
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }

    override fun initializeContent(): DecoratedBarcodeView {
        setContentView(R.layout.activity_pairing_scan)
        findViewById<View>(R.id.pairing_scan_back).setOnClickListener { cancel() }
        findViewById<View>(R.id.pairing_scan_cancel).setOnClickListener { cancel() }

        // targetSdk 35 draws behind the system bars: keep the top bar below the status bar and
        // the scanner's status text above the navigation bar.
        val topBar = findViewById<View>(R.id.pairing_scan_top_bar)
        val topBarPadding = topBar.paddingTop
        ViewCompat.setOnApplyWindowInsetsListener(topBar) { view, insets ->
            view.updatePadding(top = topBarPadding + insets.getInsets(WindowInsetsCompat.Type.systemBars()).top)
            insets
        }
        val root = findViewById<View>(R.id.pairing_scan_root)
        val rootPadding = root.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            view.updatePadding(bottom = rootPadding + insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom)
            insets
        }

        return findViewById(R.id.pairing_scan_scanner)
    }

    /** Leave without a result; the launcher then reports "no contents". */
    private fun cancel() {
        setResult(RESULT_CANCELED)
        finish()
    }
}
