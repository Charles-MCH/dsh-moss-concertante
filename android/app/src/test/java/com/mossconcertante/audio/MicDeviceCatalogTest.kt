package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM coverage for microphone device enumeration/filtering, stable identifiers and
 * Chinese display-name mapping (MicDeviceCatalog). No Android framework is touched.
 */
class MicDeviceCatalogTest {

    private fun builtin(name: String = "Built-in Mic") =
        RawMicDevice(MicDeviceTypes.BUILTIN_MIC, "", name)

    private fun wired(name: String = "Wired Headset") =
        RawMicDevice(MicDeviceTypes.WIRED_HEADSET, "", name)

    private fun usb(name: String = "USB Audio") =
        RawMicDevice(MicDeviceTypes.USB_DEVICE, "", name)

    private fun btSco(address: String = "AA:BB:CC:DD:EE:01", name: String = "Buds") =
        RawMicDevice(MicDeviceTypes.BLUETOOTH_SCO, address, name)

    private fun ble(name: String = "LE Buds") =
        RawMicDevice(MicDeviceTypes.BLE_HEADSET, "", name)

    @Test
    fun filtersKnownOutputOnlyTypesAndKeepsEveryMicrophoneFamily() {
        val raw = listOf(
            builtin(),
            wired(),
            RawMicDevice(MicDeviceTypes.USB_DEVICE, "", "USB Audio"),
            RawMicDevice(MicDeviceTypes.USB_HEADSET, "", "USB Headset"),
            RawMicDevice(MicDeviceTypes.USB_ACCESSORY, "", "USB Dock"),
            btSco(),
            ble(),
            RawMicDevice(MicDeviceTypes.WIRED_HEADPHONES, "", "Headphones"),
            RawMicDevice(MicDeviceTypes.BLUETOOTH_A2DP, "", "A2DP"),
            RawMicDevice(MicDeviceTypes.HDMI, "", "HDMI"),
            RawMicDevice(MicDeviceTypes.HDMI_ARC, "", "HDMI ARC"),
            RawMicDevice(MicDeviceTypes.BLE_SPEAKER, "", "BLE Speaker"),
            RawMicDevice(MicDeviceTypes.REMOTE_SUBMIX, "", "Remote Submix"),
            RawMicDevice(MicDeviceTypes.HEARING_AID, "", "Hearing Aid"),
            RawMicDevice(MicDeviceTypes.DOCK, "", "Dock"),
            RawMicDevice(MicDeviceTypes.BUILTIN_SPEAKER, "", "Speaker"),
        )
        val options = MicDeviceCatalog.build(raw)
        assertEquals(
            listOf(
                MicKind.BUILTIN,
                MicKind.WIRED_HEADSET,
                MicKind.USB,
                MicKind.USB,
                MicKind.USB,
                MicKind.BLUETOOTH_SCO,
                MicKind.BLE_HEADSET,
            ),
            options.map { it.kind },
        )
        // Output-only types never become selectable microphones.
        assertFalse(options.any { it.productName == "Headphones" || it.productName == "A2DP" })
        assertFalse(options.any { it.productName == "HDMI" || it.productName == "BLE Speaker" })
        assertFalse(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.WIRED_HEADPHONES))
        assertFalse(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.BLUETOOTH_A2DP))
        assertTrue(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.BUILTIN_MIC))
        assertTrue(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.WIRED_HEADSET))
        assertTrue(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.BLUETOOTH_SCO))
        assertTrue(MicDeviceCatalog.isSupportedInputType(MicDeviceTypes.BLE_HEADSET))
    }

    @Test
    fun namesMapToChineseLabelsWithProductNameForHeadsets() {
        val options = MicDeviceCatalog.build(listOf(
            RawMicDevice(MicDeviceTypes.BUILTIN_MIC, "", "Built-in Mic"),
            RawMicDevice(MicDeviceTypes.WIRED_HEADSET, "", "Test Headset"),
            RawMicDevice(MicDeviceTypes.BLUETOOTH_SCO, "AA:BB:CC:DD:EE:01", "Buds Pro"),
            RawMicDevice(MicDeviceTypes.BLE_HEADSET, "", "LE Buds"),
            RawMicDevice(MicDeviceTypes.USB_DEVICE, "", "USB Audio"),
        ))
        assertEquals(
            listOf(
                "机身麦克风",
                "有线耳机麦克风（Test Headset）",
                "蓝牙耳机麦克风（Buds Pro）",
                "蓝牙耳机麦克风（LE Buds）",
                "USB 麦克风（USB Audio）",
            ),
            options.map { it.displayName },
        )
        // Mixed-headset kinds share the readable base name but keep distinct kinds.
        assertEquals(MicKind.BLUETOOTH_SCO, options[2].kind)
        assertEquals(MicKind.BLE_HEADSET, options[3].kind)
        assertTrue(options[2].bluetooth && options[3].bluetooth)
        assertFalse(options[1].bluetooth)
    }

    @Test
    fun duplicateDevicesGetNumberedNamesAndDistinctStableKeys() {
        val options = MicDeviceCatalog.build(listOf(
            builtin("Built-in Mic"),
            builtin("Built-in Mic"),
            builtin("Built-in Mic"),
            btSco("AA:BB:CC:DD:EE:01", "Buds"),
            btSco("AA:BB:CC:DD:EE:01", "Buds"),
        ))
        assertEquals(
            listOf("机身麦克风", "机身麦克风 #2", "机身麦克风 #3", "蓝牙耳机麦克风（Buds）", "蓝牙耳机麦克风（Buds） #2"),
            options.map { it.displayName },
        )
        assertEquals(5, options.map { it.key }.toSet().size)
        assertEquals("type:15|name:built-in mic", options[0].key)
        assertEquals("type:15|name:built-in mic|#2", options[1].key)
        assertEquals("type:7|addr:aa:bb:cc:dd:ee:01", options[3].key)
        assertEquals("type:7|addr:aa:bb:cc:dd:ee:01|#2", options[4].key)
    }

    @Test
    fun unknownTypesFallBackToTypeNumberPlusSequence() {
        val options = MicDeviceCatalog.build(listOf(
            RawMicDevice(99, "", "Mystery A"),
            RawMicDevice(100, "", "Mystery B"),
            RawMicDevice(99, "", "Mystery C"),
            RawMicDevice(MicDeviceTypes.TELEPHONY, "", "Telephony"),
        ))
        assertEquals(
            listOf(
                "未知麦克风（类型 99） #1",
                "未知麦克风（类型 100） #1",
                "未知麦克风（类型 99） #2",
                "未知麦克风（类型 18） #1",
            ),
            options.map { it.displayName },
        )
        assertTrue(options.all { it.kind == MicKind.OTHER && !it.bluetooth })
        assertEquals(4, options.map { it.key }.toSet().size)
        assertEquals("type:99|name:mystery a", options[0].key)
        assertEquals("type:99|name:mystery c", options[2].key)
        assertEquals("type:18|name:telephony", options[3].key)
    }

    @Test
    fun stableKeyIsTypePlusNormalizedAddressIndependentOfProductName() {
        val a = MicDeviceCatalog.build(listOf(btSco("AA:BB:CC:DD:EE:01", "Buds"))).single()
        val b = MicDeviceCatalog.build(listOf(btSco("aa:bb:cc:dd:ee:01", "Renamed Headset"))).single()
        assertEquals("type:7|addr:aa:bb:cc:dd:ee:01", a.key)
        assertEquals(a.key, b.key)
        assertEquals("AA:BB:CC:DD:EE:01".lowercase(), a.address)
        // Different address -> different device.
        val c = MicDeviceCatalog.build(listOf(btSco("AA:BB:CC:DD:EE:02", "Buds"))).single()
        assertNotEquals(a.key, c.key)
        // Empty address falls back to the product name.
        val d = MicDeviceCatalog.build(listOf(RawMicDevice(MicDeviceTypes.WIRED_HEADSET, "", "  USB   DAC  "))).single()
        assertEquals("type:3|name:usb dac", d.key)
        assertEquals("USB DAC", d.productName)
        assertEquals("有线耳机麦克风（USB DAC）", d.displayName)
    }

    @Test
    fun anonymisedBluetoothAddressFallsBackToProductNameSoTwoHeadsetsStayDistinct() {
        val anonymised = "02:00:00:00:00:00"
        val options = MicDeviceCatalog.build(listOf(
            btSco(anonymised, "Buds Pro"),
            btSco(anonymised, "Car Kit"),
        ))
        assertEquals(2, options.map { it.key }.toSet().size)
        assertEquals("type:7|name:buds pro", options[0].key)
        assertEquals("type:7|name:car kit", options[1].key)
        assertEquals("", options[0].address)
        assertEquals("蓝牙耳机麦克风（Buds Pro）", options[0].displayName)

        val sameAcrossEnumerations = MicDeviceCatalog.build(listOf(btSco(anonymised, "Buds Pro"), btSco(anonymised, "Car Kit")))
        assertEquals(options.map { it.key }, sameAcrossEnumerations.map { it.key })
    }

    @Test
    fun routedDeviceIsNamedLikeThePickerEntryAndUnknownRoutedTypesStillGetALabel() {
        val options = MicDeviceCatalog.build(listOf(
            builtin(),
            btSco("AA:BB:CC:DD:EE:01", "Buds Pro"),
            RawMicDevice(MicDeviceTypes.BLE_HEADSET, "", "LE Buds"),
        ))
        val routedBt = MicDeviceCatalog.describe(btSco("aa:bb:cc:dd:ee:01", "Buds Pro"), options)
        assertEquals(options[1].key, routedBt.key)
        assertEquals("蓝牙耳机麦克风（Buds Pro）", routedBt.displayName)

        val routedBuiltin = MicDeviceCatalog.describe(builtin("Different product name"), options)
        assertEquals(options[0].key, routedBuiltin.key)
        assertEquals("机身麦克风", routedBuiltin.displayName)

        // A routed device the picker filtered out still yields a non-empty fallback label.
        val routedTelephony = MicDeviceCatalog.describe(
            RawMicDevice(MicDeviceTypes.TELEPHONY, "", ""),
            options,
        )
        assertEquals("type:18", routedTelephony.key)
        assertEquals("未知麦克风（类型 18） #1", routedTelephony.displayName)
        assertEquals(MicKind.OTHER, routedTelephony.kind)

        val routedUnknown = MicDeviceCatalog.describe(RawMicDevice(123, "", ""), options)
        assertEquals("未知麦克风（类型 123） #1", routedUnknown.displayName)
    }

    @Test
    fun typeConstantsMatchTheAndroidAudioDeviceInfoValues() {
        // Values read from the API 35 android.jar (AudioDeviceInfo). Pinned here so a typo in
        // the pure mirror cannot silently break filtering or key encoding.
        assertEquals(0, MicDeviceTypes.UNKNOWN)
        assertEquals(3, MicDeviceTypes.WIRED_HEADSET)
        assertEquals(4, MicDeviceTypes.WIRED_HEADPHONES)
        assertEquals(5, MicDeviceTypes.LINE_ANALOG)
        assertEquals(6, MicDeviceTypes.LINE_DIGITAL)
        assertEquals(7, MicDeviceTypes.BLUETOOTH_SCO)
        assertEquals(8, MicDeviceTypes.BLUETOOTH_A2DP)
        assertEquals(9, MicDeviceTypes.HDMI)
        assertEquals(10, MicDeviceTypes.HDMI_ARC)
        assertEquals(11, MicDeviceTypes.USB_DEVICE)
        assertEquals(12, MicDeviceTypes.USB_ACCESSORY)
        assertEquals(13, MicDeviceTypes.DOCK)
        assertEquals(14, MicDeviceTypes.FM)
        assertEquals(15, MicDeviceTypes.BUILTIN_MIC)
        assertEquals(16, MicDeviceTypes.FM_TUNER)
        assertEquals(17, MicDeviceTypes.TV_TUNER)
        assertEquals(18, MicDeviceTypes.TELEPHONY)
        assertEquals(19, MicDeviceTypes.AUX_LINE)
        assertEquals(20, MicDeviceTypes.IP)
        assertEquals(21, MicDeviceTypes.BUS)
        assertEquals(22, MicDeviceTypes.USB_HEADSET)
        assertEquals(23, MicDeviceTypes.HEARING_AID)
        assertEquals(24, MicDeviceTypes.BUILTIN_SPEAKER_SAFE)
        assertEquals(25, MicDeviceTypes.REMOTE_SUBMIX)
        assertEquals(26, MicDeviceTypes.BLE_HEADSET)
        assertEquals(27, MicDeviceTypes.BLE_SPEAKER)
        assertEquals(29, MicDeviceTypes.HDMI_EARC)
        assertEquals(30, MicDeviceTypes.BLE_BROADCAST)
        assertEquals(31, MicDeviceTypes.DOCK_ANALOG)

        // USB variants share the USB family; line/telephony inputs are listed as OTHER.
        assertEquals(MicKind.USB, MicDeviceCatalog.kindOf(MicDeviceTypes.USB_HEADSET))
        assertEquals(MicKind.USB, MicDeviceCatalog.kindOf(MicDeviceTypes.USB_ACCESSORY))
        assertEquals(MicKind.OTHER, MicDeviceCatalog.kindOf(MicDeviceTypes.LINE_ANALOG))
        assertEquals(MicKind.OTHER, MicDeviceCatalog.kindOf(MicDeviceTypes.TELEPHONY))
    }

    @Test
    fun emptyInputListProducesNoOptions() {
        assertTrue(MicDeviceCatalog.build(emptyList()).isEmpty())
        assertNull(MicDeviceCatalog.build(listOf(RawMicDevice(MicDeviceTypes.WIRED_HEADPHONES))).firstOrNull())
    }
}
