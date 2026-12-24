package com.mossconcertante.ui

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.mossconcertante.R
import com.mossconcertante.protocol.ClipboardPairing
import com.mossconcertante.protocol.PairingPayload
import com.mossconcertante.protocol.PairingResult

/** Thin wrapper so screens can trigger the camera scanner from a button onClick. */
class PairingScanner internal constructor(private val launchAction: () -> Unit) {
    fun launch() = launchAction()
}

/** QR scans always carry the full pairing payload (Host address + token). */
private fun handlePairingText(
    text: String,
    onPaired: (PairingResult.Valid) -> Unit,
    onMessage: (String) -> Unit,
) {
    when (val parsed = PairingPayload.parse(text)) {
        is PairingResult.Valid -> onPaired(parsed)
        is PairingResult.Invalid -> onMessage("配对内容无效：${parsed.message}")
    }
}

/**
 * Runtime CAMERA permission + ZXing embedded scanner (offline, no Google Play services).
 * Refusing permission, having no camera or failing to open the scanner never blocks manual
 * entry; the UI always offers the clipboard fallback ([readClipboardPairing]).
 */
@Composable
fun rememberPairingScanner(
    onPaired: (PairingResult.Valid) -> Unit,
    onMessage: (String) -> Unit,
): PairingScanner {
    val context = LocalContext.current
    val currentOnPaired = rememberUpdatedState(onPaired)
    val currentOnMessage = rememberUpdatedState(onMessage)
    val scanLauncher = rememberLauncherForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (contents != null) {
            handlePairingText(contents, { currentOnPaired.value(it) }, { currentOnMessage.value(it) })
        }
    }
    fun launchScanner() {
        val options = ScanOptions()
            // Portrait + a top bar with "返回" / "取消" (the stock CaptureActivity is landscape-only
            // and has no exit control). Results come back through ScanContract exactly as before.
            .setCaptureActivity(PortraitCaptureActivity::class.java)
            .setDesiredBarcodeFormats(BarcodeFormat.QR_CODE.name)
            .setPrompt(context.getString(R.string.pairing_scan_prompt))
            .setBeepEnabled(false)
            // The activity locks itself to portrait (manifest + onCreate); do not let the
            // library re-lock the orientation to the current display rotation.
            .setOrientationLocked(false)
            .setBarcodeImageEnabled(false)
        try {
            scanLauncher.launch(options)
        } catch (_: Exception) {
            currentOnMessage.value("无法启动相机扫码（可能没有可用相机）。请改用“粘贴访问令牌”或手动填写。")
        }
    }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            launchScanner()
        } else {
            currentOnMessage.value("未授予相机权限，无法扫码。可改用“粘贴访问令牌”，或直接在下方手动填写地址与令牌。")
        }
    }
    return PairingScanner {
        val hasCamera = context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
        when {
            !hasCamera -> currentOnMessage.value("此设备没有可用相机，无法扫码。请使用“粘贴访问令牌”或手动填写。")
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED -> launchScanner()
            else -> {
                try {
                    permissionLauncher.launch(Manifest.permission.CAMERA)
                } catch (_: Exception) {
                    currentOnMessage.value("无法请求相机权限。请改用“粘贴访问令牌”或手动填写。")
                }
            }
        }
    }
}

/**
 * Read text from the clipboard and treat it as either a full pairing payload
 * (Host address + token -> [onPaired]) or a bare `mlg_…` access token
 * (-> [onToken], the Host address stays as typed). Fallback when scanning is
 * unavailable; the token is never placed into a URL or logged.
 */
fun readClipboardPairing(
    context: Context,
    onPaired: (PairingResult.Valid) -> Unit,
    onToken: (String) -> Unit,
    onMessage: (String) -> Unit,
) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
    val clip = clipboard?.primaryClip
    if (clip == null || clip.itemCount == 0) {
        onMessage("剪贴板为空。请先在 Host 设置页复制配对内容或访问令牌，再回到这里点“粘贴访问令牌”。")
        return
    }
    val text = try {
        clip.getItemAt(0).coerceToText(context)?.toString()
    } catch (_: Exception) {
        null
    }
    if (text.isNullOrBlank()) {
        onMessage("剪贴板中没有文本。请先在 Host 设置页复制配对内容或访问令牌。")
        return
    }
    when (val parsed = PairingPayload.parseClipboard(text)) {
        is ClipboardPairing.Payload -> onPaired(parsed.pairing)
        is ClipboardPairing.TokenOnly -> onToken(parsed.token)
        is ClipboardPairing.Invalid -> onMessage("粘贴的内容无效：${parsed.message}")
    }
}
