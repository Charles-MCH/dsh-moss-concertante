package com.mossconcertante.audio

/**
 * Pure-Kotlin microphone device catalog / selection policy.
 *
 * Nothing in this file imports `android.*`: enumeration, filtering, stable identifiers,
 * Chinese display names, fallback selection and persistence encoding are unit-tested on the
 * JVM. The Android layer ([AndroidMicDevices] / [MicRouteManager]) converts
 * `AudioManager.getDevices(GET_DEVICES_INPUTS/OUTPUTS)` into [RawMicDevice] and performs the
 * framework side effects (`AudioRecord.setPreferredDevice`, SCO / communication device
 * routing). See the real-device acceptance checklist for what only hardware can prove.
 */

/**
 * Mirrors of the `android.media.AudioDeviceInfo.TYPE_*` constants used by the catalog.
 * Kept as plain ints so the policy runs in a local JVM unit test without android.jar.
 * Values verified against the API 35 android.jar (e.g. TYPE_WIRED_HEADSET = 3,
 * TYPE_BUILTIN_MIC = 15, TYPE_BLUETOOTH_SCO = 7, TYPE_BLE_HEADSET = 26).
 */
object MicDeviceTypes {
    const val UNKNOWN = 0
    const val BUILTIN_EARPIECE = 1
    const val BUILTIN_SPEAKER = 2
    const val WIRED_HEADSET = 3
    const val WIRED_HEADPHONES = 4
    const val LINE_ANALOG = 5
    const val LINE_DIGITAL = 6
    const val BLUETOOTH_SCO = 7
    const val BLUETOOTH_A2DP = 8
    const val HDMI = 9
    const val HDMI_ARC = 10
    const val USB_DEVICE = 11
    const val USB_ACCESSORY = 12
    const val DOCK = 13
    const val FM = 14
    const val BUILTIN_MIC = 15
    const val FM_TUNER = 16
    const val TV_TUNER = 17
    const val TELEPHONY = 18
    const val AUX_LINE = 19
    const val IP = 20
    const val BUS = 21
    const val USB_HEADSET = 22
    const val HEARING_AID = 23
    const val BUILTIN_SPEAKER_SAFE = 24
    const val REMOTE_SUBMIX = 25
    const val BLE_HEADSET = 26
    const val BLE_SPEAKER = 27
    const val ECHO_REFERENCE = 28
    const val HDMI_EARC = 29
    const val BLE_BROADCAST = 30
    const val DOCK_ANALOG = 31
}

/** Device families the picker knows how to label. [ordinal] is also the UI listing order. */
enum class MicKind(val baseName: String, val autoPriority: Int, val bluetooth: Boolean) {
    BUILTIN("机身麦克风", 4, false),
    WIRED_HEADSET("有线耳机麦克风", 2, false),
    USB("USB 麦克风", 3, false),
    BLUETOOTH_SCO("蓝牙耳机麦克风", 0, true),
    BLE_HEADSET("蓝牙耳机麦克风", 1, true),
    OTHER("未知麦克风", 5, false),
}

/** Raw facts of one input device, as read from the Android framework. */
data class RawMicDevice(
    val type: Int,
    val address: String = "",
    val productName: String = "",
)

/**
 * One selectable microphone. [key] is the stable persisted identifier: derived from the
 * device type plus its address (or product name when the address is empty / anonymised),
 * never from the session-scoped `AudioDeviceInfo.id`. [occurrence] disambiguates devices
 * that share the same type/address/product identity.
 */
data class MicDeviceOption(
    val key: String,
    val type: Int,
    val kind: MicKind,
    val address: String,
    val productName: String,
    val displayName: String,
    val occurrence: Int = 1,
) {
    val bluetooth: Boolean get() = kind.bluetooth
}

object MicDeviceCatalog {
    /** Android anonymises Bluetooth addresses to this constant for regular apps. */
    private const val ANONYMISED_BLUETOOTH_ADDRESS = "02:00:00:00:00:00"
    private const val MAX_PRODUCT_NAME = 28

    /**
     * Known `AudioDeviceInfo` types that are never microphone inputs: outputs (earpiece,
     * speaker, headphones, A2DP, HDMI, hearing aid, BLE speaker/broadcast), tuners,
     * remote submix, echo reference, etc. Unrecognised type numbers are NOT dropped: they
     * are listed with the type-number fallback name (e.g. "未知麦克风（类型 99） #1").
     */
    private val EXCLUDED_TYPES: Set<Int> = setOf(
        MicDeviceTypes.UNKNOWN,
        MicDeviceTypes.BUILTIN_EARPIECE,
        MicDeviceTypes.BUILTIN_SPEAKER,
        MicDeviceTypes.WIRED_HEADPHONES,
        MicDeviceTypes.BLUETOOTH_A2DP,
        MicDeviceTypes.HDMI,
        MicDeviceTypes.HDMI_ARC,
        MicDeviceTypes.DOCK,
        MicDeviceTypes.FM,
        MicDeviceTypes.FM_TUNER,
        MicDeviceTypes.TV_TUNER,
        MicDeviceTypes.IP,
        MicDeviceTypes.HEARING_AID,
        MicDeviceTypes.BUILTIN_SPEAKER_SAFE,
        MicDeviceTypes.REMOTE_SUBMIX,
        MicDeviceTypes.BLE_SPEAKER,
        MicDeviceTypes.ECHO_REFERENCE,
        MicDeviceTypes.HDMI_EARC,
        MicDeviceTypes.BLE_BROADCAST,
        MicDeviceTypes.DOCK_ANALOG,
    )

    fun kindOf(type: Int): MicKind = when (type) {
        MicDeviceTypes.BUILTIN_MIC -> MicKind.BUILTIN
        MicDeviceTypes.WIRED_HEADSET -> MicKind.WIRED_HEADSET
        MicDeviceTypes.USB_DEVICE, MicDeviceTypes.USB_HEADSET, MicDeviceTypes.USB_ACCESSORY -> MicKind.USB
        MicDeviceTypes.BLUETOOTH_SCO -> MicKind.BLUETOOTH_SCO
        MicDeviceTypes.BLE_HEADSET -> MicKind.BLE_HEADSET
        else -> MicKind.OTHER
    }

    /** True when [type] can be a microphone input (unknown types pass through as OTHER). */
    fun isSupportedInputType(type: Int): Boolean = type !in EXCLUDED_TYPES

    /** Lower-cased, trimmed address; the anonymised Bluetooth placeholder counts as no address. */
    fun normalizeAddress(address: String): String {
        val a = address.trim().lowercase()
        return if (a == ANONYMISED_BLUETOOTH_ADDRESS) "" else a
    }

    fun normalizeProductName(name: String): String = name.trim().replace(Regex("\\s+"), " ")

    /** Human-readable fallback label for an Android device type (diagnostics). */
    fun typeLabel(type: Int): String = when (type) {
        MicDeviceTypes.BUILTIN_MIC -> "内置麦克风"
        MicDeviceTypes.WIRED_HEADSET -> "有线耳机"
        MicDeviceTypes.USB_DEVICE -> "USB 设备"
        MicDeviceTypes.USB_HEADSET -> "USB 耳机"
        MicDeviceTypes.USB_ACCESSORY -> "USB 配件"
        MicDeviceTypes.BLUETOOTH_SCO -> "蓝牙 SCO"
        MicDeviceTypes.BLE_HEADSET -> "蓝牙 LE 耳机"
        MicDeviceTypes.TELEPHONY -> "电话音频"
        MicDeviceTypes.LINE_ANALOG -> "模拟线路输入"
        MicDeviceTypes.LINE_DIGITAL -> "数字线路输入"
        MicDeviceTypes.BUS -> "总线音频"
        else -> "类型 $type"
    }

    /**
     * Filters the raw input list and assigns stable keys and readable Chinese names.
     * Output keeps the input order; duplicate identities get a `|#n` key suffix and a
     * ` #n` name suffix. Unrecognised types always show `（类型 N） #n`.
     */
    fun build(rawDevices: List<RawMicDevice>): List<MicDeviceOption> {
        val keyCounts = HashMap<String, Int>()
        val nameCounts = HashMap<String, Int>()
        val result = ArrayList<MicDeviceOption>(rawDevices.size)
        for (raw in rawDevices) {
            if (!isSupportedInputType(raw.type)) continue
            val kind = kindOf(raw.type)
            val address = normalizeAddress(raw.address)
            val product = normalizeProductName(raw.productName).take(MAX_PRODUCT_NAME)
            val identity = buildString {
                append("type:").append(raw.type)
                if (address.isNotEmpty()) {
                    append("|addr:").append(address)
                } else if (product.isNotEmpty()) {
                    append("|name:").append(product.lowercase())
                }
            }
            val keyOccurrence = (keyCounts[identity] ?: 0) + 1
            keyCounts[identity] = keyOccurrence
            val key = if (keyOccurrence == 1) identity else "$identity|#$keyOccurrence"
            val base = kind.baseName
            val named = when (kind) {
                MicKind.BUILTIN, MicKind.OTHER -> base
                else -> if (product.isNotEmpty()) "$base（$product）" else base
            }
            // Unknown types are numbered per type number ("类型 99 #1", "类型 99 #2"), not
            // across every unknown type; known families are numbered per readable label.
            val nameKey = if (kind == MicKind.OTHER) "$named（类型 ${raw.type}）" else named
            val nameOccurrence = (nameCounts[nameKey] ?: 0) + 1
            nameCounts[nameKey] = nameOccurrence
            val displayName = when {
                kind == MicKind.OTHER -> "$nameKey #$nameOccurrence"
                nameOccurrence > 1 -> "$named #$nameOccurrence"
                else -> named
            }
            result += MicDeviceOption(
                key = key,
                type = raw.type,
                kind = kind,
                address = address,
                productName = product,
                displayName = displayName,
                occurrence = nameOccurrence,
            )
        }
        return result
    }

    /**
     * Names the device the audio framework actually routed to (`AudioRecord.getRoutedDevice`).
     * Prefers the matching picker option so diagnostics read the same label as the dropdown;
     * falls back to a single-device label (e.g. for a routed type the picker filtered out).
     */
    fun describe(raw: RawMicDevice, options: List<MicDeviceOption>): MicDeviceOption {
        val single = build(listOf(raw)).firstOrNull()
            ?: return MicDeviceOption(
                key = "type:${raw.type}",
                type = raw.type,
                kind = kindOf(raw.type),
                address = normalizeAddress(raw.address),
                productName = normalizeProductName(raw.productName).take(MAX_PRODUCT_NAME),
                displayName = typeLabel(raw.type),
                occurrence = 1,
            )
        val normalizedProduct = normalizeProductName(raw.productName).take(MAX_PRODUCT_NAME)
        return options.firstOrNull { it.key == single.key }
            ?: options.firstOrNull {
                it.type == single.type && it.address == single.address && it.productName == normalizedProduct
            }
            // Built-in mic product names can differ between the routed-device snapshot and
            // the inventory (e.g. "Built-in Mic" vs "Built-in Mic Back"): match on type.
            ?: options.firstOrNull {
                it.type == single.type && it.address == single.address &&
                    (single.kind == MicKind.BUILTIN || single.kind == MicKind.WIRED_HEADSET)
            }
            ?: single
    }
}

/** Encoding of the persisted microphone preference. `auto` = follow the system / best input. */
object MicSelectionCodec {
    const val AUTO = "auto"

    fun normalize(raw: String?): String {
        val value = raw?.trim().orEmpty()
        return if (value.isEmpty() || value.equals(AUTO, ignoreCase = true)) AUTO else value
    }

    fun isAuto(key: String?): Boolean = normalize(key) == AUTO

    /** True when [key] is a stable identifier previously produced for a Bluetooth headset. */
    fun isBluetoothKey(key: String?): Boolean {
        val value = key?.trim().orEmpty()
        return value.startsWith("type:${MicDeviceTypes.BLUETOOTH_SCO}|") ||
            value.startsWith("type:${MicDeviceTypes.BLE_HEADSET}|") ||
            value == "type:${MicDeviceTypes.BLUETOOTH_SCO}" ||
            value == "type:${MicDeviceTypes.BLE_HEADSET}"
    }
}

/**
 * Minimal key/value contract for persisting the microphone selection. [SecureSettings]
 * implements it on top of the Keystore-backed EncryptedSharedPreferences; JVM tests use an
 * in-memory fake to cover read/write/normalisation without the Android framework.
 */
interface MicSelectionStorage {
    fun readMicSelection(): String?

    /** Persists [value]; returns false when the encrypted store could not commit. */
    fun writeMicSelection(value: String): Boolean
}

/** Pure read/write wrapper that normalises blank / unknown encodings to "auto". */
class MicSelectionStore(private val storage: MicSelectionStorage) {
    fun load(): String = MicSelectionCodec.normalize(storage.readMicSelection())

    fun save(selectionKey: String): Boolean = storage.writeMicSelection(MicSelectionCodec.normalize(selectionKey))
}

enum class MicFallbackReason {
    /** The saved device is not in the current inventory (disconnected / never seen). */
    SAVED_DEVICE_UNAVAILABLE,

    /** The saved device is Bluetooth and the BLUETOOTH_CONNECT permission is missing. */
    BLUETOOTH_PERMISSION_MISSING,

    /** Bluetooth SCO routing could not be established; the device is temporarily excluded. */
    BLUETOOTH_ROUTE_FAILED,
}

/** Result of resolving a persisted selection against the currently connected inputs. */
data class MicResolution(
    /** Normalised persisted preference (`auto` or a device key). Never rewritten by fallback. */
    val selectionKey: String,
    val auto: Boolean,
    /** Device the policy wants to use; null = no known input, let the system pick. */
    val chosen: MicDeviceOption?,
    /** True when [chosen] must be forced with AudioRecord.setPreferredDevice. */
    val forced: Boolean,
    val usedFallback: Boolean,
    val fallbackReason: MicFallbackReason?,
    /** User-facing notice (fallback / missing permission / no input), null when healthy. */
    val notice: String?,
    /** True when Bluetooth devices are present but the permission gate hides them. */
    val bluetoothDegraded: Boolean,
    /** Devices the picker may offer under the current permission state. */
    val selectable: List<MicDeviceOption>,
)

/**
 * Pure selection policy.
 *
 *  - `auto`: pick the best usable input: Bluetooth SCO → Bluetooth LE headset → wired
 *    headset → USB → built-in → other. A chosen headset/USB is forced; when only the
 *    built-in mic is left the policy does NOT force it so the system default route is
 *    followed. Bluetooth options are skipped without BLUETOOTH_CONNECT (with a notice).
 *  - explicit key: force that exact device while it is present and usable. If it vanished,
 *    if it is Bluetooth without permission, or if it is in [unusableKeys] (SCO route
 *    failed), fall back to the built-in mic (else the best non-Bluetooth input) with a
 *    notice. The persisted preference is kept so the device resumes when it returns.
 */
object MicSelectionPolicy {
    const val NOTICE_BLUETOOTH_PERMISSION =
        "未授予“附近设备”权限（BLUETOOTH_CONNECT）：蓝牙耳机麦克风不可用，仅可使用机身 / 有线 / USB 麦克风。"

    const val NOTICE_NO_INPUT = "未检测到可用的麦克风输入设备，将使用系统默认输入设备。"

    fun noticeBluetoothRouteFailed(fallbackName: String): String =
        "蓝牙耳机麦克风未能建立 SCO 通话路由，已回退到${fallbackName}。请确认耳机已连接后重新选择麦克风。"

    fun resolve(
        savedKey: String?,
        devices: List<MicDeviceOption>,
        bluetoothAllowed: Boolean,
        unusableKeys: Set<String> = emptySet(),
    ): MicResolution {
        val key = MicSelectionCodec.normalize(savedKey)
        val auto = key == MicSelectionCodec.AUTO
        val bluetoothDegraded = !bluetoothAllowed && devices.any { it.bluetooth }
        val selectable = devices.filter { bluetoothAllowed || !it.bluetooth }
        val usable = selectable.filter { it.key !in unusableKeys }
        val failedBluetoothPresent = bluetoothAllowed && devices.any { it.bluetooth && it.key in unusableKeys }

        if (auto) {
            val chosen = usable.minWithOrNull(
                compareBy<MicDeviceOption> { it.kind.autoPriority }.thenBy { devices.indexOf(it) },
            )
            val forced = chosen != null && chosen.kind != MicKind.BUILTIN && chosen.kind != MicKind.OTHER
            val notices = ArrayList<String>()
            if (chosen == null) notices += NOTICE_NO_INPUT
            if (bluetoothDegraded) notices += NOTICE_BLUETOOTH_PERMISSION
            if (failedBluetoothPresent && chosen?.bluetooth != true) {
                notices += noticeBluetoothRouteFailed(chosen?.displayName ?: "系统默认输入设备")
            }
            return MicResolution(
                selectionKey = key,
                auto = true,
                chosen = chosen,
                forced = forced,
                usedFallback = false,
                fallbackReason = null,
                notice = notices.takeIf { it.isNotEmpty() }?.joinToString(" "),
                bluetoothDegraded = bluetoothDegraded,
                selectable = selectable,
            )
        }

        val saved = devices.firstOrNull { it.key == key }
        val savedIsBluetooth = saved?.bluetooth == true || (saved == null && MicSelectionCodec.isBluetoothKey(key))
        val savedUnavailable = saved == null ||
            saved.key in unusableKeys ||
            (saved.bluetooth && !bluetoothAllowed)
        if (saved != null && !savedUnavailable) {
            return MicResolution(
                selectionKey = key,
                auto = false,
                chosen = saved,
                forced = true,
                usedFallback = false,
                fallbackReason = null,
                notice = null,
                bluetoothDegraded = bluetoothDegraded,
                selectable = selectable,
            )
        }

        val fallback = usable.firstOrNull { it.kind == MicKind.BUILTIN } ?: usable.firstOrNull()
        val reason = when {
            savedIsBluetooth && !bluetoothAllowed -> MicFallbackReason.BLUETOOTH_PERMISSION_MISSING
            savedIsBluetooth && (saved?.key ?: key) in unusableKeys -> MicFallbackReason.BLUETOOTH_ROUTE_FAILED
            else -> MicFallbackReason.SAVED_DEVICE_UNAVAILABLE
        }
        val fallbackName = fallback?.displayName ?: "系统默认输入设备"
        val notice = when (reason) {
            MicFallbackReason.BLUETOOTH_PERMISSION_MISSING ->
                "已选的蓝牙耳机麦克风需要“附近设备”权限（BLUETOOTH_CONNECT），当前不可用，已回退到$fallbackName；授权后重试。"
            MicFallbackReason.BLUETOOTH_ROUTE_FAILED -> noticeBluetoothRouteFailed(fallbackName)
            MicFallbackReason.SAVED_DEVICE_UNAVAILABLE ->
                "已保存的麦克风当前不可用，已回退到$fallbackName。请重新连接设备或重新选择麦克风。" +
                    if (fallback == null) " $NOTICE_NO_INPUT" else ""
        }
        return MicResolution(
            selectionKey = key,
            auto = false,
            chosen = fallback,
            forced = fallback != null,
            usedFallback = true,
            fallbackReason = reason,
            notice = notice,
            bluetoothDegraded = bluetoothDegraded,
            selectable = selectable,
        )
    }
}
