package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM coverage for microphone selection: auto priority (Bluetooth first), stable
 * device identity, fallback when the saved device disappears, permission degradation and
 * persistence read/write/normalisation (through an in-memory MicSelectionStorage).
 */
class MicSelectionPolicyTest {

    private fun builtin(name: String = "Built-in Mic") =
        RawMicDevice(MicDeviceTypes.BUILTIN_MIC, "", name)

    private fun wired(name: String = "Wired Headset") =
        RawMicDevice(MicDeviceTypes.WIRED_HEADSET, "", name)

    private fun usb(name: String = "USB Audio") =
        RawMicDevice(MicDeviceTypes.USB_DEVICE, "", name)

    private fun btSco(address: String = "AA:BB:CC:DD:EE:01", name: String = "Buds Pro") =
        RawMicDevice(MicDeviceTypes.BLUETOOTH_SCO, address, name)

    private fun ble(name: String = "LE Buds") =
        RawMicDevice(MicDeviceTypes.BLE_HEADSET, "", name)

    private fun options(vararg raw: RawMicDevice): List<MicDeviceOption> = MicDeviceCatalog.build(raw.toList())

    private fun opt(options: List<MicDeviceOption>, kind: MicKind): MicDeviceOption =
        options.first { it.kind == kind }

    @Test
    fun autoPrefersBluetoothScoThenBleThenWiredThenUsbThenBuiltin() {
        val all = options(builtin(), usb(), wired(), ble(), btSco())
        val sco = opt(all, MicKind.BLUETOOTH_SCO)
        val le = opt(all, MicKind.BLE_HEADSET)
        val wiredOpt = opt(all, MicKind.WIRED_HEADSET)
        val usbOpt = opt(all, MicKind.USB)
        val builtinOpt = opt(all, MicKind.BUILTIN)

        val withSco = MicSelectionPolicy.resolve("auto", all, bluetoothAllowed = true)
        assertSame(sco, withSco.chosen)
        assertTrue(withSco.forced)
        assertTrue(withSco.auto)
        assertFalse(withSco.usedFallback)
        assertNull(withSco.notice)
        assertEquals(MicSelectionCodec.AUTO, withSco.selectionKey)

        val withoutSco = MicSelectionPolicy.resolve("auto", all - sco, bluetoothAllowed = true)
        assertSame(le, withoutSco.chosen)
        assertTrue(withoutSco.forced)

        val wiredOnly = MicSelectionPolicy.resolve("auto", options(builtin(), usb(), wired()), bluetoothAllowed = true)
        assertEquals(wiredOpt, wiredOnly.chosen)
        assertTrue(wiredOnly.forced)

        val usbOnly = MicSelectionPolicy.resolve("auto", options(builtin(), usb()), bluetoothAllowed = true)
        assertEquals(usbOpt, usbOnly.chosen)
        assertTrue(usbOnly.forced)

        val builtinOnly = MicSelectionPolicy.resolve("auto", options(builtin()), bluetoothAllowed = true)
        assertEquals(builtinOpt, builtinOnly.chosen)
        // Built-in-only auto follows the system default instead of pinning the device.
        assertFalse(builtinOnly.forced)
    }

    @Test
    fun autoWithOnlyUnknownInputsLeavesTheSystemDefaultUnforced() {
        val other = options(RawMicDevice(99, "", "Mystery")).single()
        val resolution = MicSelectionPolicy.resolve("", listOf(other), bluetoothAllowed = true)
        assertSame(other, resolution.chosen)
        assertFalse(resolution.forced)
        assertFalse(resolution.usedFallback)
    }

    @Test
    fun autoWithoutBluetoothPermissionSkipsBluetoothAndNotifies() {
        val all = options(builtin(), btSco(), wired())
        val resolution = MicSelectionPolicy.resolve(MicSelectionCodec.AUTO, all, bluetoothAllowed = false)
        assertEquals(MicKind.WIRED_HEADSET, resolution.chosen?.kind)
        assertTrue(resolution.forced)
        assertTrue(resolution.bluetoothDegraded)
        assertEquals(MicSelectionPolicy.NOTICE_BLUETOOTH_PERMISSION, resolution.notice)
        assertFalse(resolution.usedFallback)
        assertTrue(resolution.selectable.none { it.bluetooth })
        assertEquals(2, resolution.selectable.size)

        // Only Bluetooth + built-in left: the built-in mic is used, still with the notice.
        val onlyBuiltinLeft = MicSelectionPolicy.resolve(
            MicSelectionCodec.AUTO,
            options(builtin(), btSco()),
            bluetoothAllowed = false,
        )
        assertEquals(MicKind.BUILTIN, onlyBuiltinLeft.chosen?.kind)
        assertFalse(onlyBuiltinLeft.forced)
        assertTrue(onlyBuiltinLeft.bluetoothDegraded)
        assertEquals(MicSelectionPolicy.NOTICE_BLUETOOTH_PERMISSION, onlyBuiltinLeft.notice)
    }

    @Test
    fun explicitSavedDeviceIsChosenAndForcedWhenStillPresent() {
        val all = options(builtin(), wired(), btSco())
        val wiredOpt = opt(all, MicKind.WIRED_HEADSET)
        val resolution = MicSelectionPolicy.resolve(wiredOpt.key, all, bluetoothAllowed = true)
        assertSame(wiredOpt, resolution.chosen)
        assertTrue(resolution.forced)
        assertFalse(resolution.auto)
        assertFalse(resolution.usedFallback)
        assertNull(resolution.fallbackReason)
        assertNull(resolution.notice)
        assertEquals(wiredOpt.key, resolution.selectionKey)

        // Explicitly choosing the built-in mic while a headset is connected must force it
        // (otherwise the system would keep preferring the headset).
        val builtinOpt = opt(all, MicKind.BUILTIN)
        val chosenBuiltin = MicSelectionPolicy.resolve(builtinOpt.key, all, bluetoothAllowed = true)
        assertSame(builtinOpt, chosenBuiltin.chosen)
        assertTrue(chosenBuiltin.forced)
        assertNull(chosenBuiltin.notice)
    }

    @Test
    fun savedDeviceThatDisappearedFallsBackToBuiltinAndKeepsTheSavedKey() {
        val old = options(builtin(), btSco(), wired())
        val savedBt = opt(old, MicKind.BLUETOOTH_SCO).key
        // Headset unplugged: only built-in + USB remain (USB is not picked as fallback).
        val now = options(builtin(), usb())
        val resolution = MicSelectionPolicy.resolve(savedBt, now, bluetoothAllowed = true)
        assertEquals(savedBt, resolution.selectionKey)
        assertEquals(MicKind.BUILTIN, resolution.chosen?.kind)
        assertTrue(resolution.forced)
        assertTrue(resolution.usedFallback)
        assertEquals(MicFallbackReason.SAVED_DEVICE_UNAVAILABLE, resolution.fallbackReason)
        assertNotNull(resolution.notice)
        assertTrue(resolution.notice!!.contains("已保存的麦克风当前不可用"))
        assertTrue(resolution.notice!!.contains("机身麦克风"))

        val savedWired = opt(old, MicKind.WIRED_HEADSET).key
        val afterUnplug = MicSelectionPolicy.resolve(savedWired, options(builtin(), btSco()), bluetoothAllowed = true)
        assertEquals(MicKind.BUILTIN, afterUnplug.chosen?.kind)
        assertEquals(MicFallbackReason.SAVED_DEVICE_UNAVAILABLE, afterUnplug.fallbackReason)
        assertTrue(afterUnplug.usedFallback)
        assertEquals(savedWired, afterUnplug.selectionKey)
    }

    @Test
    fun fallbackUsesBestNonBluetoothInputWhenNoBuiltinMicExists() {
        val all = options(wired(), usb())
        val savedBtKey = options(btSco()).single().key
        val resolution = MicSelectionPolicy.resolve(savedBtKey, all, bluetoothAllowed = true)
        assertEquals(MicKind.WIRED_HEADSET, resolution.chosen?.kind)
        assertTrue(resolution.forced)
        assertTrue(resolution.usedFallback)
        assertEquals(MicFallbackReason.SAVED_DEVICE_UNAVAILABLE, resolution.fallbackReason)
        assertTrue(resolution.notice!!.contains("有线耳机麦克风"))
        assertFalse(resolution.notice!!.contains("机身麦克风"))
    }

    @Test
    fun savedBluetoothDeviceWithoutPermissionFallsBackWithPermissionReason() {
        val all = options(builtin(), btSco(), wired())
        val savedBt = opt(all, MicKind.BLUETOOTH_SCO).key

        val resolution = MicSelectionPolicy.resolve(savedBt, all, bluetoothAllowed = false)
        assertEquals(MicKind.BUILTIN, resolution.chosen?.kind)
        assertTrue(resolution.forced)
        assertTrue(resolution.usedFallback)
        assertEquals(MicFallbackReason.BLUETOOTH_PERMISSION_MISSING, resolution.fallbackReason)
        assertTrue(resolution.notice!!.contains("BLUETOOTH_CONNECT"))
        assertTrue(resolution.notice!!.contains("机身麦克风"))
        assertTrue(resolution.bluetoothDegraded)
        assertEquals(savedBt, resolution.selectionKey)

        // Permission missing AND the headset not currently connected: still the permission reason.
        val notConnected = MicSelectionPolicy.resolve(savedBt, options(builtin()), bluetoothAllowed = false)
        assertEquals(MicFallbackReason.BLUETOOTH_PERMISSION_MISSING, notConnected.fallbackReason)
    }

    @Test
    fun failedBluetoothRouteExcludesTheDeviceAndFallsBackWithoutRewritingThePreference() {
        val all = options(builtin(), btSco(), wired())
        val savedBt = opt(all, MicKind.BLUETOOTH_SCO).key

        val manual = MicSelectionPolicy.resolve(savedBt, all, bluetoothAllowed = true, unusableKeys = setOf(savedBt))
        assertEquals(MicKind.BUILTIN, manual.chosen?.kind)
        assertTrue(manual.usedFallback)
        assertEquals(MicFallbackReason.BLUETOOTH_ROUTE_FAILED, manual.fallbackReason)
        assertTrue(manual.notice!!.contains("SCO"))
        assertTrue(manual.notice!!.contains("机身麦克风"))
        assertEquals(savedBt, manual.selectionKey)

        val auto = MicSelectionPolicy.resolve(MicSelectionCodec.AUTO, all, bluetoothAllowed = true, unusableKeys = setOf(savedBt))
        assertEquals(MicKind.WIRED_HEADSET, auto.chosen?.kind)
        assertTrue(auto.forced)
        assertFalse(auto.usedFallback)
        assertTrue(auto.notice!!.contains("SCO"))

        // Once the key is usable again the saved Bluetooth selection resolves normally.
        val retried = MicSelectionPolicy.resolve(savedBt, all, bluetoothAllowed = true)
        assertEquals(savedBt, retried.chosen?.key)
        assertNull(retried.notice)
        assertFalse(retried.usedFallback)
    }

    @Test
    fun emptyInventoryYieldsNoChoiceWithANotice() {
        val auto = MicSelectionPolicy.resolve(MicSelectionCodec.AUTO, emptyList(), bluetoothAllowed = true)
        assertNull(auto.chosen)
        assertFalse(auto.forced)
        assertFalse(auto.usedFallback)
        assertEquals(MicSelectionPolicy.NOTICE_NO_INPUT, auto.notice)

        val manual = MicSelectionPolicy.resolve("type:3|name:wired headset", emptyList(), bluetoothAllowed = true)
        assertNull(manual.chosen)
        assertFalse(manual.forced)
        assertTrue(manual.usedFallback)
        assertEquals(MicFallbackReason.SAVED_DEVICE_UNAVAILABLE, manual.fallbackReason)
        assertTrue(manual.notice!!.contains(MicSelectionPolicy.NOTICE_NO_INPUT))
    }

    @Test
    fun unknownSavedKeyFallsBackAndSelectionCodecNormalisesInput() {
        val all = options(builtin(), wired())
        val resolution = MicSelectionPolicy.resolve("type:7|addr:gone", all, bluetoothAllowed = true)
        assertEquals(MicKind.BUILTIN, resolution.chosen?.kind)
        assertTrue(resolution.usedFallback)

        assertEquals(MicSelectionCodec.AUTO, MicSelectionCodec.normalize(null))
        assertEquals(MicSelectionCodec.AUTO, MicSelectionCodec.normalize(""))
        assertEquals(MicSelectionCodec.AUTO, MicSelectionCodec.normalize("   "))
        assertEquals(MicSelectionCodec.AUTO, MicSelectionCodec.normalize(" AUTO "))
        assertTrue(MicSelectionCodec.isAuto("Auto"))
        val key = opt(all, MicKind.WIRED_HEADSET).key
        assertEquals(key, MicSelectionCodec.normalize("  $key  "))
        assertFalse(MicSelectionCodec.isAuto(key))
    }

    @Test
    fun bluetoothKeysAreRecognisedFromTheirStableEncoding() {
        val bt = options(btSco()).single()
        val le = options(ble()).single()
        val builtinOpt = options(builtin()).single()
        assertTrue(MicSelectionCodec.isBluetoothKey(bt.key))
        assertTrue(MicSelectionCodec.isBluetoothKey(le.key))
        assertFalse(MicSelectionCodec.isBluetoothKey(builtinOpt.key))
        assertFalse(MicSelectionCodec.isBluetoothKey(MicSelectionCodec.AUTO))
        assertFalse(MicSelectionCodec.isBluetoothKey(null))
    }

    private class FakeStorage(
        var raw: String? = null,
        var acceptWrites: Boolean = true,
    ) : MicSelectionStorage {
        var writes = 0
        override fun readMicSelection(): String? = raw
        override fun writeMicSelection(value: String): Boolean {
            writes++
            if (!acceptWrites) return false
            raw = value
            return true
        }
    }

    @Test
    fun selectionStoreLoadsDefaultsSavesAndNormalisesThroughStorage() {
        val storage = FakeStorage(raw = null)
        val store = MicSelectionStore(storage)
        assertEquals(MicSelectionCodec.AUTO, store.load())

        val bt = options(btSco()).single()
        assertTrue(store.save(bt.key))
        assertEquals(bt.key, storage.raw)
        assertEquals(bt.key, store.load())
        assertEquals(1, storage.writes)

        // Saving blank / "AUTO" stores the canonical auto marker.
        assertTrue(store.save("  AUTO  "))
        assertEquals(MicSelectionCodec.AUTO, storage.raw)
        assertEquals(MicSelectionCodec.AUTO, store.load())

        // A corrupt/legacy raw value loads as auto instead of crashing.
        storage.raw = "   "
        assertEquals(MicSelectionCodec.AUTO, store.load())
        storage.raw = null
        assertEquals(MicSelectionCodec.AUTO, store.load())
    }

    @Test
    fun selectionStoreReportsWriteFailureButStillReturnsTheNormalisedValueFromMemory() {
        val storage = FakeStorage(raw = null, acceptWrites = false)
        val store = MicSelectionStore(storage)
        assertFalse(store.save("type:15|name:built-in mic"))
        assertEquals(1, storage.writes)
        assertEquals(MicSelectionCodec.AUTO, store.load())
    }

    @Test
    fun savedDeviceKeyRoundTripsThroughTheStoreAndSurvivesReEnumeration() {
        val storage = FakeStorage()
        val store = MicSelectionStore(storage)
        val first = MicDeviceCatalog.build(listOf(builtin(), wired(), btSco("AA:BB:CC:DD:EE:01", "Buds Pro")))
        val chosen = opt(first, MicKind.BLUETOOTH_SCO)
        assertTrue(store.save(chosen.key))
        val persisted = store.load()
        assertEquals(chosen.key, persisted)

        // Re-enumeration in a different order (device ids are never part of the key) still
        // resolves to the same headset when it is connected.
        val second = MicDeviceCatalog.build(listOf(btSco("AA:BB:CC:DD:EE:01", "Buds Pro"), builtin(), wired()))
        val resolution = MicSelectionPolicy.resolve(persisted, second, bluetoothAllowed = true)
        assertEquals(chosen.key, resolution.chosen?.key)
        assertEquals("蓝牙耳机麦克风（Buds Pro）", resolution.chosen?.displayName)
        assertFalse(resolution.usedFallback)
        assertNull(resolution.notice)

        // Unplugged: the same persisted key now resolves to a built-in fallback + notice.
        val third = MicDeviceCatalog.build(listOf(builtin()))
        val unavailable = MicSelectionPolicy.resolve(persisted, third, bluetoothAllowed = true)
        assertEquals(MicKind.BUILTIN, unavailable.chosen?.kind)
        assertTrue(unavailable.usedFallback)
        assertEquals(persisted, unavailable.selectionKey)
    }
}
