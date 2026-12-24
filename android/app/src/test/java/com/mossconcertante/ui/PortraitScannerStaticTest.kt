package com.mossconcertante.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Document
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Static review of the portrait QR scanner.
 *
 * The Activity itself (camera preview, decode loop, result intent) needs a device or emulator and
 * stays a manual acceptance step; what can be checked on the JVM is everything that made the
 * stock ZXing scanner unusable on a phone: the registration (portrait, not exported), the layout
 * (scanner plus two labelled exit controls), the bilingual copy and the wiring (PairingActions
 * launches this Activity; both controls finish with RESULT_CANCELED).
 */
class PortraitScannerStaticTest {

    private fun moduleFile(relative: String): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("cannot locate $relative from ${File("").absolutePath}")
    }

    private fun parse(relative: String): Document =
        DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(moduleFile(relative))

    private fun elements(doc: Document): List<Element> {
        val nodes = doc.getElementsByTagName("*")
        return (0 until nodes.length).mapNotNull { nodes.item(it) as? Element }
    }

    private fun strings(relative: String): Map<String, String> =
        elements(parse(relative))
            .filter { it.tagName == "string" }
            .associate { it.getAttribute("name") to it.textContent }

    @Test
    fun scannerActivityIsRegisteredPortraitAndNotExported() {
        val activities = elements(parse("src/main/AndroidManifest.xml")).filter { it.tagName == "activity" }
        val scanner = activities.firstOrNull { it.getAttribute("android:name") == ".ui.PortraitCaptureActivity" }
        assertNotNull("AndroidManifest.xml registers .ui.PortraitCaptureActivity", scanner)
        assertEquals("portrait", scanner!!.getAttribute("android:screenOrientation"))
        assertEquals("false", scanner.getAttribute("android:exported"))
    }

    @Test
    fun portraitLayoutHasScannerAndBothExitControls() {
        val views = elements(parse("src/main/res/layout/activity_pairing_scan.xml"))
        val byId = views.filter { it.getAttribute("android:id").isNotEmpty() }
            .associateBy { it.getAttribute("android:id") }
        assertEquals(
            setOf(
                "@+id/pairing_scan_root",
                "@+id/pairing_scan_top_bar",
                "@+id/pairing_scan_back",
                "@+id/pairing_scan_cancel",
                "@+id/pairing_scan_scanner",
            ),
            byId.keys,
        )

        // Vertical column: the scanner sits below the top bar instead of behind it.
        assertEquals("vertical", byId.getValue("@+id/pairing_scan_root").getAttribute("android:orientation"))

        val scanner = byId.getValue("@+id/pairing_scan_scanner")
        assertEquals("com.journeyapps.barcodescanner.DecoratedBarcodeView", scanner.tagName)
        // The preview is cropped through a TextureView (it is not the only thing on screen).
        assertEquals("true", scanner.getAttribute("app:zxing_use_texture_view"))

        val back = byId.getValue("@+id/pairing_scan_back")
        assertEquals("@string/pairing_scan_back", back.getAttribute("android:contentDescription"))
        val cancel = byId.getValue("@+id/pairing_scan_cancel")
        assertEquals("@string/pairing_scan_cancel", cancel.getAttribute("android:text"))
        assertEquals("true", cancel.getAttribute("android:clickable"))
    }

    @Test
    fun scannerStringsExistInBothLanguages() {
        val zh = strings("src/main/res/values/strings.xml")
        val en = strings("src/main/res/values-en/strings.xml")
        val keys = zh.keys.filter { it.startsWith("pairing_scan_") }.toSet()
        assertEquals(
            setOf("pairing_scan_title", "pairing_scan_back", "pairing_scan_cancel", "pairing_scan_prompt"),
            keys,
        )
        for (key in keys) {
            assertTrue("$key has Chinese copy", zh.getValue(key).isNotBlank())
            assertTrue("$key has English copy", en[key]?.isNotBlank() == true)
        }
    }

    @Test
    fun pairingActionsLaunchesThePortraitScannerAndBothControlsCancel() {
        val actions = moduleFile("src/main/java/com/mossconcertante/ui/PairingActions.kt").readText()
        assertTrue(
            "PairingActions launches the portrait scanner",
            actions.contains("setCaptureActivity(PortraitCaptureActivity::class.java)"),
        )
        assertTrue(
            "the library orientation lock stays off (the activity locks itself to portrait)",
            actions.contains("setOrientationLocked(false)"),
        )

        val activity = moduleFile("src/main/java/com/mossconcertante/ui/PortraitCaptureActivity.kt").readText()
        assertTrue("extends the ZXing CaptureActivity", activity.contains(": CaptureActivity()"))
        assertTrue("locks portrait in code as well", activity.contains("ActivityInfo.SCREEN_ORIENTATION_PORTRAIT"))
        for (id in listOf("R.id.pairing_scan_back", "R.id.pairing_scan_cancel")) {
            val at = activity.indexOf(id)
            assertTrue("$id is wired", at >= 0)
            val wiring = activity.substring(at, minOf(activity.length, at + 200))
            assertTrue("$id cancels", wiring.contains("cancel()"))
        }
        val cancel = activity.substring(activity.indexOf("private fun cancel()"))
        assertTrue("cancel returns RESULT_CANCELED", cancel.contains("setResult(RESULT_CANCELED)"))
        assertTrue("cancel finishes the activity", cancel.contains("finish()"))
    }
}
