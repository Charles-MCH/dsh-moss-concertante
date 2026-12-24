package com.mossconcertante.audio

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.mossconcertante.data.SecureSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Android side of microphone selection / Bluetooth SCO routing.
 *
 * Shared process-wide (AppContainer): the settings UI uses [snapshot] to list selectable
 * inputs, the foreground [com.mossconcertante.call.CallSession] [attach]es while a call is
 * live and receives a [MicRouteUpdate] whenever the capture should be (re)built with a
 * different preferred input device.
 *
 * This file is only the Android adapter: AudioManager / AudioDeviceCallback / SCO broadcast
 * receiver / main-thread Handler. The selection and SCO state machine lives in the pure
 * [MicRouteController] (JVM-tested with a fake AudioManager).
 *
 * Routing policy (decided by the pure [MicSelectionPolicy]):
 *  - Auto: Bluetooth SCO → BLE headset → wired headset → USB → built-in → other. A chosen
 *    headset/USB is forced with `AudioRecord.setPreferredDevice`; built-in-only auto leaves
 *    the device unset so the system default is followed.
 *  - Explicit device: forced. A Bluetooth choice additionally establishes the SCO route:
 *      * API 31+: `AudioManager.setCommunicationDevice(btDevice)` (and
 *        `clearCommunicationDevice()` when leaving Bluetooth / ending the call).
 *      * API 26–30: `setMode(MODE_IN_COMMUNICATION)` + `setSpeakerphoneOn(false)` +
 *        `startBluetoothSco()`; leaving Bluetooth / ending the call restores the previous
 *        mode + speakerphone state and calls `stopBluetoothSco()`. An AUTOMATIC retry after a
 *        failed attempt (the loudspeaker fallback is already audible) keeps the current
 *        speakerphone state and only restarts SCO; the speakerphone is turned off again only
 *        when the SCO route actually becomes ready (H1).
 *    `ACTION_SCO_AUDIO_STATE_UPDATED` and `AudioDeviceCallback` drive the asynchronous
 *    transitions (SCO connected, headset plugged/unplugged) with a bounded timeout. If the
 *    route cannot be established the policy falls back (built-in / best non-Bluetooth)
 *    with a visible notice, without overwriting the saved preference.
 */
class MicRouteManager(context: Context, settings: SecureSettings) {
    private val appContext = context.applicationContext
    private val audioManager: AudioManager? = appContext.getSystemService(AudioManager::class.java)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val store = MicSelectionStore(settings)
    private val scheduler = HandlerMicRouteScheduler(mainHandler)
    /** F (diagnostics only): Android adapter whose output reads feed the route event ring. */
    private val audioPort = AndroidRouteAudioPort(audioManager)

    private val _snapshot = MutableStateFlow(MicUiSnapshot())
    val snapshot: StateFlow<MicUiSnapshot> = _snapshot.asStateFlow()

    private val controller = MicRouteController(
        api31 = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S,
        audioPort = audioPort,
        store = store,
        scheduler = scheduler,
        // Wall-clock epoch ms: only used to stamp the per-call route-failure history
        // (lastRouteFailureAt) so it can be compared with the host diagnostics timestamps.
        // Timeouts/cooldowns are scheduled by Handler, not derived from this clock.
        clock = { System.currentTimeMillis() },
        bluetoothAllowed = { computeBluetoothAllowed() },
        onSnapshot = { snapshotValue -> _snapshot.value = snapshotValue },
    )

    private var deviceCallbackRegistered = false
    private var scoReceiverRegistered = false

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            controller.onAudioDevicesChanged("devices-added")
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            controller.onAudioDevicesChanged("devices-removed")
        }
    }

    private val scoReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, SCO_STATE_NONE)) {
                AudioManager.SCO_AUDIO_STATE_CONNECTED -> controller.onScoConnected()
                AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> controller.onScoDisconnected()
                AudioManager.SCO_AUDIO_STATE_CONNECTING -> controller.onScoConnecting()
                AudioManager.SCO_AUDIO_STATE_ERROR -> controller.onScoError()
            }
        }
    }

    init {
        if (audioManager != null) {
            try {
                audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler)
                deviceCallbackRegistered = true
            } catch (_: Exception) {
                deviceCallbackRegistered = false
            }
        }
        controller.init()
    }

    /** Register the live call listener (main thread) and return the current routing decision. */
    fun attach(listener: MicRouteListener): MicRouteUpdate {
        runOnMain {
            registerScoReceiver()
            controller.attach(listener)
        }
        return controller.currentUpdate()
    }

    /** Unregister the live call listener and restore every audio route we changed. */
    fun detach() {
        runOnMain {
            controller.detach()
            unregisterScoReceiver()
        }
    }

    /** F (diagnostics only): per-call measured output-route / SCO broadcast snapshot. */
    fun routeDiagnostics(): OutputRouteSnapshot = controller.routeDiagnostics()

    /**
     * Persist and apply a new selection (`auto` or a [MicDeviceOption.key]). Works with or
     * without an active call; an attached call rebuilds capture immediately. Returns true
     * only when the Keystore-backed store committed the value.
     */
    fun select(selectionKey: String): Boolean {
        val normalized = MicSelectionCodec.normalize(selectionKey)
        val saved = store.save(normalized)
        runOnMain {
            controller.onSelect(saved)
        }
        return saved
    }

    /** Re-evaluate the BLUETOOTH_CONNECT gate (after a runtime permission result). */
    fun onPermissionsChanged() {
        runOnMain {
            controller.onPermissionsChanged(computeBluetoothAllowed())
        }
    }

    /** Ground-truth routed input reported by the live AudioRecord (capture-control thread → main). */
    fun onCaptureRoutedDevice(deviceKey: String) {
        runOnMain {
            controller.onCaptureRoutedDevice(deviceKey)
        }
    }

    /** Current permission state, for diagnostics/tests without touching the snapshot. */
    internal fun bluetoothAllowedNow(): Boolean = computeBluetoothAllowed()

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    private fun registerScoReceiver() {
        if (scoReceiverRegistered) return
        try {
            ContextCompat.registerReceiver(
                appContext,
                scoReceiver,
                IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED),
                ContextCompat.RECEIVER_EXPORTED,
            )
            scoReceiverRegistered = true
        } catch (_: Exception) {
            scoReceiverRegistered = false
        }
    }

    private fun unregisterScoReceiver() {
        if (!scoReceiverRegistered) return
        scoReceiverRegistered = false
        try {
            appContext.unregisterReceiver(scoReceiver)
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun computeBluetoothAllowed(): Boolean = try {
        val permission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Manifest.permission.BLUETOOTH_CONNECT
        } else {
            Manifest.permission.BLUETOOTH
        }
        ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED
    } catch (_: Exception) {
        false
    }

    private companion object {
        const val SCO_STATE_NONE = -2
    }
}

/** Main-thread Handler delayed-task scheduler for [MicRouteController]. */
internal class HandlerMicRouteScheduler(private val handler: Handler) : MicRouteScheduler {
    private val lock = Any()
    private val runnables = HashMap<Long, Runnable>()
    private var nextToken = 1L

    override fun postDelayed(delayMs: Long, task: () -> Unit): Long {
        var token = 0L
        val runnable = Runnable {
            synchronized(lock) { runnables.remove(token) }
            task()
        }
        synchronized(lock) {
            token = nextToken++
            runnables[token] = runnable
        }
        handler.postDelayed(runnable, delayMs)
        return token
    }

    override fun cancel(token: Long) {
        val runnable = synchronized(lock) { runnables.remove(token) }
        if (runnable != null) handler.removeCallbacks(runnable)
    }
}

/**
 * Production [RouteAudioPort] over the framework AudioManager. Every call is guarded so an
 * OEM rejection cannot break the routing loop. Kept as a small injectable seam: JVM tests
 * drive [MicRouteController] with a fake AudioManager port and assert the call order (in
 * particular that API 31+ never sets speakerphone, and that API < 31 pending never turns the
 * loudspeaker on while SCO is still connecting).
 */
internal class AndroidRouteAudioPort(private val audioManager: AudioManager?) : RouteAudioPort {
    override val audioMode: Int
        get() = try {
            audioManager?.mode ?: -1
        } catch (_: Exception) {
            -1
        }

    override val speakerphoneActive: Boolean
        get() = try {
            audioManager?.isSpeakerphoneOn ?: false
        } catch (_: Exception) {
            false
        }

    override val speakerphoneOn: Int
        get() = try {
            if (audioManager?.isSpeakerphoneOn == true) 1 else 0
        } catch (_: Exception) {
            -1
        }

    override val scoOn: Int
        get() = try {
            if (audioManager?.isBluetoothScoOn == true) 1 else 0
        } catch (_: Exception) {
            -1
        }

    override val commDeviceType: Int
        get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                audioManager?.communicationDevice?.type ?: -1
            } catch (_: Exception) {
                -1
            }
        } else {
            -1
        }

    /**
     * F (diagnostics only): routed output of the REAL playback track owned by PlaybackEngine
     * (registered by [AndroidPcmSink]), never a separate probe track. -1 when no real playback
     * track exists at the sampling moment or the read fails (unknown).
     */
    override val outputRoutedType: Int
        get() = PlaybackOutputRoute.sample()?.type ?: -1

    /** Same real-track source as [outputRoutedType]; -1 = unknown / no live real track. */
    override val outputRoutedId: Int
        get() = PlaybackOutputRoute.sample()?.id ?: -1

    /**
     * One coherent read: the routed type/id pair comes from a SINGLE sample of the real
     * playback track (synchronised with the other measured fields). No probe track exists.
     */
    override fun measure(): OutputRouteSample {
        val routed = PlaybackOutputRoute.sample()
        return OutputRouteSample(
            audioMode = audioMode,
            speakerphoneOn = speakerphoneOn,
            commDeviceType = commDeviceType,
            scoOn = scoOn,
            outputRoutedType = routed?.type ?: -1,
            outputRoutedId = routed?.id ?: -1,
        )
    }

    override fun inventory(): List<MicRouteEntry> =
        audioManager?.let { AndroidMicDevices.inventory(it) } ?: emptyList()

    override fun outputInventory(): List<RouteDeviceRef> =
        audioManager?.let { AndroidMicDevices.outputRefs(it) } ?: emptyList()

    override fun setMode(mode: Int) {
        val manager = audioManager ?: return
        if (manager.mode != mode) manager.mode = mode
    }

    override fun setSpeakerphoneOn(on: Boolean) {
        val manager = audioManager ?: return
        manager.isSpeakerphoneOn = on
    }

    override fun setCommunicationDevice(device: RouteDeviceRef): Boolean {
        val manager = audioManager ?: return false
        val info = findDevice(manager, device.id) ?: return false
        return manager.setCommunicationDevice(info)
    }

    override fun clearCommunicationDevice() {
        val manager = audioManager ?: return
        manager.clearCommunicationDevice()
    }

    override fun startBluetoothSco() {
        val manager = audioManager ?: return
        manager.startBluetoothSco()
    }

    override fun stopBluetoothSco() {
        val manager = audioManager ?: return
        manager.stopBluetoothSco()
    }

    override fun setBluetoothScoOn(on: Boolean) {
        val manager = audioManager ?: return
        manager.isBluetoothScoOn = on
    }

    private fun findDevice(manager: AudioManager, id: Int): AudioDeviceInfo? = try {
        val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        outputs.firstOrNull { it.id == id } ?: inputs.firstOrNull { it.id == id }
    } catch (_: Exception) {
        null
    }
}

/** Framework-independent Bluetooth route audio operations (JVM-testable seam). */
internal interface BluetoothAudioOps<T> {
    fun setMode(mode: Int)
    fun setSpeakerphoneOn(on: Boolean)
    fun setCommunicationDevice(device: T): Boolean
    fun clearCommunicationDevice()
    fun startBluetoothSco()
    fun stopBluetoothSco()
    fun setBluetoothScoOn(on: Boolean)
}

/**
 * Bluetooth call-audio action sequence, independent of Android framework types.
 *
 * API 31+ (Android 12+): `setCommunicationDevice(bt)` is the single output selector.
 * `setSpeakerphoneOn` is deprecated there and AOSP implements it via communication-device
 * selection (`false` clears the device), so it MUST NOT be called while a Bluetooth
 * communication device is active — not while SCO is pending, not when it becomes ready,
 * and not on teardown (which only calls `clearCommunicationDevice`).
 *
 * API < 31: legacy SCO (`MODE_IN_COMMUNICATION` + speakerphone off + `startBluetoothSco`).
 * While SCO is PENDING this class never touches `isSpeakerphoneOn`: calling
 * `setSpeakerphoneOn(true)` right after `startBluetoothSco()` can abort the pending SCO link
 * on Android 11 and made every new call time out and fall back to the built-in mic + speaker.
 * The loudspeaker is turned on only by the built-in fallback path (`applyCallAudioPath`) when
 * the pending attempt fails for good (timeout/error, or the per-call attempt budget is
 * exhausted). A READY SCO link that drops falls back to built-in CAPTURE quietly and keeps the
 * currently active output path while an automatic retry is still available (C). An AUTOMATIC
 * retry of a failed key runs while that fallback is already in effect, so it passes
 * `keepSpeakerphone = true` to [enterLegacySco]: the retry must not change the active output
 * path (H1). After a timeout/error fallback that path is the loudspeaker (kept on until ready);
 * after a dropped READY SCO link it is the earpiece (kept off until ready). In both cases the
 * speakerphone is only switched off in [onBluetoothRouteReady] once SCO is really live.
 */
internal class BluetoothAudioRoute<T>(
    private val api31: Boolean,
    private val ops: BluetoothAudioOps<T>,
) {
    /** API 31+: request the Bluetooth device as the communication device. */
    fun selectCommunicationDevice(device: T): Boolean {
        if (!api31) return false
        return try {
            ops.setCommunicationDevice(device)
        } catch (_: Exception) {
            false
        }
    }

    /**
     * API 26-30 legacy SCO setup: mode -> (speakerphone off unless [keepSpeakerphone]) ->
     * startBluetoothSco -> SCO on.
     *
     * [keepSpeakerphone] is used by an AUTOMATIC retry of a failed SCO route (H1): the call has
     * already fallen back to the built-in mic while the previously active output path stays in
     * effect: the loudspeaker after a timeout/error fallback, the earpiece after a dropped READY
     * SCO link (quiet fallback, C). Turning the speakerphone off here would move a loudspeaker
     * fallback into the earpiece for the whole pending window, so the retry only re-enters the
     * communication mode and restarts SCO; [onBluetoothRouteReady] switches the speakerphone
     * off once SCO is actually proven live. A first attempt / manual selection keeps the
     * original behaviour (speakerphone off while connecting).
     */
    fun enterLegacySco(keepSpeakerphone: Boolean = false): Boolean {
        if (api31) return false
        return try {
            ops.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)
            if (!keepSpeakerphone) ops.setSpeakerphoneOn(false)
            ops.startBluetoothSco()
            try {
                ops.setBluetoothScoOn(true)
            } catch (_: Exception) {
                // Some OEM builds reject the deprecated setter; startBluetoothSco is enough.
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * While the Bluetooth route is still being established: only ensure the
     * voice-communication mode. NEVER touches isSpeakerphoneOn, on any API level:
     *  - API 31+: setSpeakerphoneOn(false) would clear the communication device (H5);
     *  - API < 31: setSpeakerphoneOn(true) while legacy SCO is pending can abort the SCO
     *    link (the every-new-call fallback regression); the speakerphone was already set to
     *    false by [enterLegacySco] and stays off until SCO is ready or the fallback runs.
     */
    fun onBluetoothPending() {
        try {
            ops.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)
        } catch (_: Exception) {
            // ignore: some OEM builds reject mode changes
        }
    }

    /**
     * Called when the Bluetooth route is ready. API 31+: ONLY ensures the communication
     * mode; it deliberately NEVER calls setSpeakerphoneOn (H5): setCommunicationDevice(bt)
     * already selected the headset and setSpeakerphoneOn(false) would clear it on Android
     * 12+. API < 31: legacy mode + speakerphone off.
     */
    fun onBluetoothRouteReady() {
        try {
            ops.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)
        } catch (_: Exception) {
            // ignore: some OEM builds reject mode changes
        }
        if (api31) return
        try {
            ops.setSpeakerphoneOn(false)
        } catch (_: Exception) {
            // ignore
        }
    }

    /**
     * Tears down the Bluetooth route. API 31+ only clears the communication device;
     * legacy stops SCO and resets the SCO flag. Never touches speakerphone here.
     */
    fun deactivate(hadCommunicationRoute: Boolean, legacyScoStarted: Boolean) {
        if (api31) {
            if (hadCommunicationRoute) {
                try {
                    ops.clearCommunicationDevice()
                } catch (_: Exception) {
                    // ignore
                }
            }
            return
        }
        if (!legacyScoStarted) return
        try {
            ops.stopBluetoothSco()
        } catch (_: Exception) {
            // ignore
        }
        try {
            ops.setBluetoothScoOn(false)
        } catch (_: Exception) {
            // ignore
        }
    }
}

/** Snapshot for the settings UI (available with or without an active call). */
data class MicUiSnapshot(
    /** Normalised persisted preference: `auto` or a device key. */
    val selection: String = MicSelectionCodec.AUTO,
    /** Devices currently offered in the picker (Bluetooth filtered out without permission). */
    val devices: List<MicDeviceOption> = emptyList(),
    /** Display name of the saved device from the full inventory; null when not connected. */
    val savedDeviceLabel: String? = null,
    val bluetoothAllowed: Boolean = false,
    /** True on API 31+ where BLUETOOTH_CONNECT is a runtime permission. */
    val bluetoothPermissionRequired: Boolean = false,
    /** Fallback / permission / persistence notice (null when healthy). */
    val notice: String? = null,
)

/** One routing decision delivered to the active call session (main thread). */
data class MicRouteUpdate(
    val revision: Long,
    /** Changes only when the capture should be rebuilt (preferred device / SCO readiness). */
    val restartRevision: Long,
    val selectionKey: String,
    /** Effective device chosen by policy; empty when no known input is available. */
    val deviceKey: String,
    val deviceName: String,
    val deviceType: Int,
    /** All enumerated input options (including Bluetooth hidden by the permission gate). */
    val devices: List<MicDeviceOption>,
    val forced: Boolean,
    /** Resolved with AudioRecord.setPreferredDevice before startRecording; null = system default. */
    val preferredDevice: RouteDeviceRef?,
    val routeLabel: String,
    val notice: String?,
    /** True once the Bluetooth SCO communication route is active. */
    val bluetoothRoute: Boolean,
    /** True while the SCO route is still being established. */
    val bluetoothPending: Boolean,
    /**
     * True while a failed Bluetooth SCO attempt still has per-call retry budget left and its
     * bounded cooldown retry is scheduled (so the current non-Bluetooth fallback is temporary).
     * Used only by the first-playback gate to keep holding through that temporary fallback;
     * it is not part of the capture target identity and never triggers a capture rebuild.
     */
    val bluetoothRetryPending: Boolean = false,
    /**
     * Raw routing preference for VOICE_COMMUNICATION over VOICE_RECOGNITION (Bluetooth SCO
     * route ready or pending). Only meaningful together with [aecRequired]: a route that
     * requires echo cancellation already plans VOICE_COMMUNICATION first, so flipping this flag
     * while [aecRequired] stays true does NOT change the AudioRecord candidate plan and must
     * not rebuild capture (M3). Use [effectiveCommunicationPreference] for change detection.
     */
    val preferCommunicationSource: Boolean = false,
    /**
     * True when this input route can pick up this phone's own loudspeaker playback and
     * therefore needs verified platform echo cancellation: built-in mic / system default /
     * bare USB mic / Bluetooth SCO. False for wired / USB headsets.
     */
    val aecRequired: Boolean = false,
    /**
     * True when the Bluetooth SCO route is actually READY (bluetoothRoute && !pending). Part
     * of the capture target identity: pending→ready must rebuild even if preferredDevice is
     * still null because the SCO input has not been enumerated yet.
     */
    val scoReady: Boolean = false,
    /** Stable ASCII notice code for diagnostics (never the Chinese notice text / device names). */
    val noticeCode: String = "",
    /**
     * Current Bluetooth route failure token for diagnostics (e.g. sco-timeout-1-of-3;
     * exhausted = `<reason>-<maxAttempts>-exhausted`). L1: cleared again when the SCO route
     * becomes ready, so a later unrelated rebuild is never labelled as a failure.
     */
    val routeFailReason: String = "",
    /**
     * A: most recent Bluetooth route failure token of THIS call (same ASCII format as
     * [routeFailReason]). Unlike [routeFailReason] it is NOT cleared when the SCO route
     * becomes ready, so the failure history of a successful retry stays observable. Reset
     * when a new call attaches. Empty when no route failure happened in this call.
     */
    val lastRouteFailure: String = "",
    /** A: wall-clock epoch ms when [lastRouteFailure] was recorded (0 = none in this call). */
    val lastRouteFailureAt: Long = 0L,
) {
    /**
     * M3: the part of [preferCommunicationSource] that actually changes the candidate plan
     * (`preferCommunicationSource && !aecRequired`). AEC-required routes are communication-first
     * regardless, so a pending/fallback flip of the raw flag alone is not a capture change.
     */
    val effectiveCommunicationPreference: Boolean
        get() = preferCommunicationSource && !aecRequired
}

fun interface MicRouteListener {
    fun onMicRouteChanged(update: MicRouteUpdate)
}

/** Android framework adapter: reads AudioManager devices into the pure inventory pairing. */
internal object AndroidMicDevices {
    fun inventory(audioManager: AudioManager): List<MicRouteEntry> {
        val inputs = try {
            audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).map { refOf(it) }
        } catch (_: Exception) {
            emptyList()
        }
        val outputs = try {
            audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { refOf(it) }
        } catch (_: Exception) {
            emptyList()
        }
        return MicRouteInventory.build(inputs, outputs)
    }

    /** F (diagnostics only): all output devices, including built-in earpiece/speaker and wired/USB. */
    fun outputRefs(audioManager: AudioManager): List<RouteDeviceRef> = try {
        audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { refOf(it) }
    } catch (_: Exception) {
        emptyList()
    }

    private fun refOf(device: AudioDeviceInfo): RouteDeviceRef = RouteDeviceRef(
        id = device.id,
        type = device.type,
        address = try {
            device.address.orEmpty()
        } catch (_: Exception) {
            ""
        },
        productName = try {
            device.productName?.toString().orEmpty()
        } catch (_: Exception) {
            ""
        },
    )
}
