package com.mossconcertante.audio

/**
 * Pure-Kotlin microphone routing controller (no `android.*` imports, JVM-testable).
 *
 * The Android adapter [MicRouteManager] supplies:
 *  - a [RouteAudioPort] backed by the framework AudioManager,
 *  - a main-thread [MicRouteScheduler],
 *  - the BLUETOOTH_CONNECT / BLUETOOTH permission check.
 *
 * JVM tests inject a fake AudioManager port + a virtual-time scheduler and assert the exact
 * call order and state transitions (first-call Bluetooth regression, SCO timeout cooldown,
 * pending→ready rebuild even when the SCO input has not been enumerated yet).
 */

/** Minimal device identity the pure controller needs (subset of AudioDeviceInfo). */
data class RouteDeviceRef(
    val id: Int,
    val type: Int,
    val address: String = "",
    val productName: String = "",
)

/** One selectable catalog option paired with its framework input / output device refs. */
internal data class MicRouteEntry(
    val option: MicDeviceOption,
    val input: RouteDeviceRef?,
    val output: RouteDeviceRef?,
)

/**
 * Audio-manager surface used by [MicRouteController]. Android: [AndroidRouteAudioPort].
 * Tests: a fake AudioManager that records every call (especially setSpeakerphoneOn).
 */
internal interface RouteAudioPort : BluetoothAudioOps<RouteDeviceRef> {
    /** AudioManager.mode (-1 unknown). */
    val audioMode: Int
    val speakerphoneActive: Boolean
    /**
     * F (diagnostics only): measured AudioManager.isSpeakerphoneOn: 1 on, 0 off, -1 read error.
     * Never used for routing decisions; only recorded around the existing calls.
     */
    val speakerphoneOn: Int
        get() = if (speakerphoneActive) 1 else 0
    /** F (diagnostics only): measured AudioManager.isBluetoothScoOn: 1 on, 0 off, -1 unknown. */
    val scoOn: Int
        get() = -1
    /** F (diagnostics only): AudioManager.communicationDevice?.type (API 31+); -1 none/unknown. */
    val commDeviceType: Int
        get() = -1
    /**
     * F (diagnostics only): AudioTrack.getRoutedDevice()?.type of the REAL playback track
     * (PlaybackEngine's live [AndroidPcmSink]); -1 when no real playback track exists at the
     * sampling moment or the read fails (unknown). Never sampled from a separate probe track.
     */
    val outputRoutedType: Int
        get() = -1
    /**
     * F (diagnostics only): AudioTrack.getRoutedDevice()?.id of the REAL playback track
     * (PlaybackEngine's live [AndroidPcmSink]); -1 when no real playback track exists at the
     * sampling moment or the read fails (unknown). Never sampled from a separate probe track.
     */
    val outputRoutedId: Int
        get() = -1
    /** Current input+output inventory as pure refs (paired by [MicRouteInventory.build]). */
    fun inventory(): List<MicRouteEntry>
    /** All output devices (built-in/wired/USB too). Default keeps Bluetooth outputs only. */
    fun outputInventory(): List<RouteDeviceRef> = inventory().mapNotNull { it.output }
    /** F (diagnostics only): one coherent read of every measured output field. */
    fun measure(): OutputRouteSample = OutputRouteSample(
        audioMode = audioMode,
        speakerphoneOn = speakerphoneOn,
        commDeviceType = commDeviceType,
        scoOn = scoOn,
        outputRoutedType = outputRoutedType,
        outputRoutedId = outputRoutedId,
    )
}

/** Delayed-task scheduler: Handler on Android, virtual clock in JVM tests. */
internal interface MicRouteScheduler {
    /** Schedules [task] after [delayMs]; returns a token accepted by [cancel]. */
    fun postDelayed(delayMs: Long, task: () -> Unit): Long
    fun cancel(token: Long)
}

/** Bounded Bluetooth SCO retry policy (pure, injectable for tests). */
internal data class BluetoothRouteFailurePolicy(
    /** Time the pending SCO route may take before it is declared failed. */
    val timeoutMs: Long = 6_000L,
    /** How long a failed Bluetooth key stays excluded before an automatic retry. */
    val cooldownMs: Long = 8_000L,
    /** Total attempts per key per call (initial + automatic retries). */
    val maxAttempts: Int = 3,
    /**
     * Delay before the FIRST automatic retry (after attempt 1 failed). Later retries keep the
     * longer [cooldownMs]. The first attempt is re-tried quickly so the fallback window stays
     * short: after a timeout fallback the loudspeaker window is only this cooldown plus the
     * retry's connect time, and after a dropped READY link (see [onScoDisconnected]) the
     * retry is what returns the call to the headset. The per-call [maxAttempts] budget and
     * the long cooldown of later retries still bound the retry loop. Rebuild churn is not a
     * concern here: pending/fallback share the same effective capture target (M3) and only a
     * really ready SCO route rebuilds capture (CaptureRebuildGate 300 ms + 3/10 s still apply).
     */
    val firstCooldownMs: Long = 1_000L,
)

/** Pure inventory pairing (same rules as the original AndroidMicDevices implementation). */
internal object MicRouteInventory {
    private val BLUETOOTH_TYPES = setOf(MicDeviceTypes.BLUETOOTH_SCO, MicDeviceTypes.BLE_HEADSET)

    fun build(inputs: List<RouteDeviceRef>, outputs: List<RouteDeviceRef>): List<MicRouteEntry> {
        val raws = ArrayList<RawMicDevice>()
        val inputInfos = ArrayList<RouteDeviceRef?>()
        val outputInfos = ArrayList<RouteDeviceRef?>()
        for (device in inputs) {
            val raw = rawOf(device)
            if (!MicDeviceCatalog.isSupportedInputType(raw.type)) continue
            raws += raw
            inputInfos += device
            outputInfos += null
        }
        // A connected Bluetooth headset is often listed as input only after SCO is active.
        // Its output AudioDeviceInfo is what setCommunicationDevice(...) expects, so keep
        // Bluetooth outputs as routable candidates even when no SCO input exists yet.
        for (device in outputs) {
            val raw = rawOf(device)
            if (raw.type !in BLUETOOTH_TYPES) continue
            val existing = raws.indices.firstOrNull { sameIdentity(raws[it], raw) }
            if (existing != null) {
                if (outputInfos[existing] == null) outputInfos[existing] = device
            } else {
                raws += raw
                inputInfos += null
                outputInfos += device
            }
        }
        val options = MicDeviceCatalog.build(raws)
        val result = ArrayList<MicRouteEntry>(options.size)
        for (i in options.indices) {
            result += MicRouteEntry(
                option = options[i],
                input = inputInfos.getOrNull(i),
                output = outputInfos.getOrNull(i),
            )
        }
        // Stable picker order: built-in, wired, USB, Bluetooth, other; then by display name.
        result.sortWith(
            compareBy<MicRouteEntry>(
                { it.option.kind.ordinal },
                { it.option.displayName },
                { it.option.key },
            ),
        )
        return result
    }

    private fun rawOf(device: RouteDeviceRef): RawMicDevice = RawMicDevice(
        type = device.type,
        address = device.address,
        productName = device.productName,
    )

    private fun sameIdentity(a: RawMicDevice, b: RawMicDevice): Boolean {
        if (a.type != b.type) return false
        val addressA = MicDeviceCatalog.normalizeAddress(a.address)
        val addressB = MicDeviceCatalog.normalizeAddress(b.address)
        if (addressA.isNotEmpty() && addressB.isNotEmpty() && addressA != addressB) return false
        val nameA = MicDeviceCatalog.normalizeProductName(a.productName).lowercase()
        val nameB = MicDeviceCatalog.normalizeProductName(b.productName).lowercase()
        if (nameA.isNotEmpty() && nameB.isNotEmpty() && nameA != nameB) return false
        // Same type with at least one matching identity component: treat as the same device.
        return addressA.isNotEmpty() || addressB.isNotEmpty() || nameA.isNotEmpty()
    }
}

/**
 * The microphone-selection state machine: attach/detach, SCO/communication-device routing,
 * bounded fallback, cooldown retries and the capture target update stream.
 *
 * All state is mutated on the caller's (main) thread. No framework types are referenced, so the
 * whole decision loop runs unchanged in JVM tests with a fake AudioManager.
 */
internal class MicRouteController(
    private val api31: Boolean,
    audioPort: RouteAudioPort,
    private val store: MicSelectionStore,
    private val scheduler: MicRouteScheduler,
    /** Wall-clock epoch milliseconds; stamped on route failures for the per-call history. */
    private val clock: () -> Long,
    private val bluetoothAllowed: () -> Boolean,
    private val onSnapshot: (MicUiSnapshot) -> Unit,
    private val retryPolicy: BluetoothRouteFailurePolicy = BluetoothRouteFailurePolicy(),
    /**
     * F (diagnostics only): side-channel output-route recorder. The controller wraps audioPort
     * with a pass-through decorator that samples the real output state before/after each
     * existing call; routing decisions, call counts, call order and timing are unchanged.
     */
    internal val diagnostics: OutputRouteDiagnosticsRecorder = OutputRouteDiagnosticsRecorder(clock),
) {
    private val audio: RouteAudioPort = OutputDiagnosticRouteAudioPort(audioPort, diagnostics, clock)
    private val bluetoothRoute = BluetoothAudioRoute(api31 = api31, ops = audio)

    // ---- state (main thread only) -------------------------------------------------------
    private var entries: List<MicRouteEntry> = emptyList()
    private var allOptions: List<MicDeviceOption> = emptyList()
    private var attachedListener: MicRouteListener? = null
    /** Bluetooth keys currently excluded from selection: in cooldown, or exhausted for this call. */
    private val failedBluetoothKeys = mutableSetOf<String>()
    private val failureAttempts = HashMap<String, Int>()
    private val cooldownTokens = HashMap<String, Long>()
    private var knownBluetoothKeys: Set<String> = emptySet()
    private var knownInitialised = false
    private var btRouteKey: String? = null
    private var btRouteReady = false
    /** True once the SCO CONNECTED broadcast arrived for the current route attempt. */
    private var scoConnectedKey: String? = null
    /** Last input device key reported by AudioRecord.getRoutedDevice() (ground truth). */
    private var lastCaptureRoutedKey: String? = null
    private var btAttempts = 0
    private var btTimeoutToken: Long? = null
    private var btRetryToken: Long? = null
    /** AudioManager mode / speakerphone state of the call before we changed it (restored at detach). */
    private var savedAudioMode: Int? = null
    private var savedSpeakerphone: Boolean? = null
    private var legacyScoStarted = false
    /**
     * C: after a READY SCO link dropped, the SCO input entry can linger in the inventory for
     * the dead link. Inventory presence is never readiness (candidate / pre-warm only); this
     * guard keeps the stale entry from being mistaken as fresh progress until it leaves the
     * inventory, while a fresh CONNECTED broadcast / routed match can still establish the
     * retried link. Cleared on ready, on a non-drop failure, on select/attach/detach and when
     * the stale entry is gone.
     */
    private var dropRetryAwaitingEvidence = false
    /**
     * H1: true only while an AUTOMATIC cooldown retry is being started. Legacy SCO then keeps
     * the currently active speakerphone state instead of forcing the earpiece path for the
     * whole pending window; the speakerphone is switched off in onBluetoothRouteReady() once
     * SCO is really live. Manual selection / a fresh call / a newly connected key keep the
     * original first-attempt behaviour (speakerphone off while connecting).
     */
    private var retryKeepsSpeaker = false
    private var lastEmitted: MicRouteUpdate? = null
    /**
     * M1: an EXPLICIT user re-selection / permission re-evaluation must re-notify the listener
     * once even when the computed route content equals [lastEmitted]. After the capture engine
     * rolled back a failed candidate it rebased its gate to the surviving old unit, so the
     * session needs this notification to hand the same target to the engine again; automatic
     * device broadcasts keep the same-content suppression (no rebuild churn).
     */
    private var forceNotifySameContent = false
    private var revision = 0L
    private var restartRevision = 0L
    private var lastPersistOk = true
    /** Last Bluetooth route failure token (ASCII, no device names); persisted for diagnostics. */
    private var lastRouteFailReason: String = ""
    /**
     * A: per-call failure HISTORY. [lastRouteFailReason] is the CURRENT failure token and is
     * cleared once the SCO route becomes ready (L1: a later rebuild is not labelled as failed).
     * These two fields are independent of that reset: they keep the most recent route failure
     * of THIS call (reason token + wall-clock time) even after a successful retry, and are
     * reset only when a new call attaches. ASCII token, no device name / address.
     */
    private var lastRouteFailure: String = ""
    private var lastRouteFailureAt: Long = 0L
    /**
     * N3: Bluetooth permission state observed by the latest refresh. [onPermissionsChanged]
     * resets the per-call failure budget only on a real denied -> allowed transition; a plain
     * re-evaluation while already allowed (e.g. a settings/store refresh wired to resume) must
     * never clear consumed attempts or pending cooldowns (M1).
     */
    private var lastBluetoothAllowed: Boolean? = null

    /** Initial inventory read (no call attached yet). */
    fun init() {
        refreshInternal("init")
    }

    /** Register the live call listener and return the current routing decision. */
    fun attach(listener: MicRouteListener): MicRouteUpdate {
        // Fresh call: allow previously failed Bluetooth routes to be tried again.
        if (btRouteKey != null) deactivateBluetoothRoute()
        restoreCallAudioState()
        cancelBtTimers()
        clearFailures()
        lastRouteFailReason = ""
        lastRouteFailure = ""
        lastRouteFailureAt = 0L
        lastEmitted = null
        scoConnectedKey = null
        lastCaptureRoutedKey = null
        diagnostics.resetForCall()
        attachedListener = listener
        // Last persist failure belongs to the previous call context; re-read the store.
        lastPersistOk = true
        refreshInternal("attach")
        recordAttachDiagnostics()
        return lastEmitted ?: fallbackUpdate()
    }

    fun currentUpdate(): MicRouteUpdate = lastEmitted ?: fallbackUpdate()

    /** F (diagnostics only): per-call measured output route + SCO broadcast snapshot. */
    fun routeDiagnostics(): OutputRouteSnapshot {
        // Refresh the output fields from the REAL playback track (PlaybackEngine's AudioTrack)
        // at snapshot time. The track may not exist yet when the first AudioManager actions are
        // recorded (attach happens before TTS playback creates it), or a later routing change may
        // happen without any AudioManager call of ours; only a live-track sample is meaningful.
        // No probe track is created here: when no live playback track exists the sample is -1
        // ("unknown") and the recorder keeps that sentinel.
        val sample = try {
            audio.measure()
        } catch (_: Exception) {
            OutputRouteSample()
        }
        diagnostics.updateOutputRoute(sample.outputRoutedType, sample.outputRoutedId)
        return diagnostics.snapshot()
    }

    /** F (diagnostics only): evidence which branch attach took and whether BT was a candidate. */
    private fun recordAttachDiagnostics() {
        val emitted = lastEmitted
        val btCandidate = allOptions.any { it.bluetooth } || entries.any { it.option.bluetooth }
        val branch = when {
            emitted == null -> "none"
            emitted.bluetoothPending -> "pending"
            // Only an actually established SCO/communication route is "connected": readiness
            // requires a CONNECTED broadcast for this attempt or a routed-device match, never
            // mere SCO-input inventory presence.
            emitted.bluetoothRoute -> "connected"
            emitted.deviceType == MicDeviceTypes.BUILTIN_MIC || emitted.preferredDevice == null -> "builtin"
            else -> "other"
        }
        diagnostics.recordAttach(btCandidate, branch)
    }

    /** Unregister the live call listener and restore every audio route we changed. */
    fun detach() {
        attachedListener = null
        deactivateBluetoothRoute()
        cancelBtTimers()
        clearFailures()
        lastEmitted = null
        scoConnectedKey = null
        lastCaptureRoutedKey = null
        refreshInternal("detach")
        // Restore the audio mode / speakerphone this call changed (wired, USB, Bluetooth and
        // built-in routes all run in the communication path while the call is live).
        restoreCallAudioState()
    }

    /** Called after a selection was persisted; re-resolves and clears failure cooldowns. */
    fun onSelect(saved: Boolean) {
        lastPersistOk = saved
        clearFailures()
        forceNotifySameContent = true
        try {
            refreshInternal("select")
        } finally {
            forceNotifySameContent = false
        }
    }

    /** Re-evaluate the BLUETOOTH_CONNECT gate (after a runtime permission result). */
    fun onPermissionsChanged(allowedNow: Boolean) {
        // N3: only a real denied -> allowed transition re-arms the per-call failure budget.
        // Repeated calls while already allowed (previously unconditional) would reset
        // failureAttempts / retryKeepsSpeaker on every refresh and turn the 3-attempt cap (M1)
        // into unbounded retries on API < 31 where the legacy BLUETOOTH permission is always
        // granted by the manifest.
        val wasAllowed = lastBluetoothAllowed
        if (allowedNow && wasAllowed == false) clearFailures()
        // M1: an explicit permission re-evaluation forces one notification, so a route that
        // previously rolled back in the capture engine gets a fresh attempt even when its
        // computed content is identical to the last emitted update.
        forceNotifySameContent = true
        try {
            refreshInternal("permissions")
        } finally {
            forceNotifySameContent = false
        }
    }

    fun onAudioDevicesChanged(reason: String) {
        refreshInternal(reason)
    }

    // ---- SCO / device callbacks ---------------------------------------------------------

    /** SCO_AUDIO_STATE_CONNECTING broadcast (diagnostics only; previously dropped by the adapter). */
    fun onScoConnecting() {
        noteScoState(OutputRouteDiagnosticsRecorder.SCO_STATE_CONNECTING, "sco-cing")
    }

    fun onScoConnected() {
        noteScoState(OutputRouteDiagnosticsRecorder.SCO_STATE_CONNECTED, "sco-conn")
        if (btRouteKey != null) {
            // The CONNECTED broadcast is a live-link ground truth for this key (unlike the
            // SCO input inventory, which is only a candidate / pre-warm signal). Record it and
            // let refreshInternal apply ScoReadiness.
            scoConnectedKey = btRouteKey
        }
        refreshInternal("sco-connected")
    }

    fun onScoDisconnected() {
        noteScoState(OutputRouteDiagnosticsRecorder.SCO_STATE_DISCONNECTED, "sco-disc")
        // A DISCONNECTED broadcast is only a DROPPED LINK when this key was previously proven
        // CONNECTED for the current attempt (the CONNECTED broadcast for this key arrived, or
        // the ready transition was proven by a routed-device match). Starting SCO emits an
        // initial DISCONNECTED / CONNECTING sequence on Android < 31 before the link exists:
        // those transitional broadcasts arrive while btRouteReady is false (and
        // scoConnectedKey is not this route) and MUST be ignored: no failure budget consumed,
        // no deactivate, no cooldown, no fallback. Treating them as a drop aborted the first
        // connection and left the call on the built-in earpiece until the retry reconnected.
        if (btRouteKey != null && btRouteReady && scoConnectedKey == btRouteKey) {
            // A really connected link dropped (Android 11 legacy SCO often reports CONNECTED and
            // then DISCONNECTED right after the first codec setup). It counts as a failed attempt
            // against the per-call budget, but the fallback of this automatic cycle stays
            // QUIET: built-in capture + the currently active output path, WITHOUT switching
            // the loudspeaker on while a retry is still available (C). The retry runs on the
            // short first cooldown and keeps that output path (H1); only a final fallback
            // (budget exhausted) or a later timeout/error turns the loudspeaker on.
            dropRetryAwaitingEvidence = true
            failBluetoothRoute("sco-dropped", keepOutputOnFallback = true)
        }
    }

    fun onScoError() {
        noteScoState(OutputRouteDiagnosticsRecorder.SCO_STATE_ERROR, "sco-err")
        if (btRouteKey != null) failBluetoothRoute("sco-error")
    }

    /** F (diagnostics only): record SCO broadcast state + one observed route event. */
    private fun noteScoState(state: Int, action: String) {
        val at = clock()
        diagnostics.recordScoState(state, at)
        val sample = try {
            audio.measure()
        } catch (_: Exception) {
            OutputRouteSample()
        }
        diagnostics.recordObserved(action, sample, at)
    }

    /**
     * Ground-truth input device reported by AudioRecord.getRoutedDevice(). If the capture is
     * already routed to the pending Bluetooth target, the route is ready even when the input
     * inventory lags behind.
     */
    fun onCaptureRoutedDevice(deviceKey: String) {
        lastCaptureRoutedKey = deviceKey
        val key = btRouteKey
        if (attachedListener != null && key != null && !btRouteReady && key == deviceKey) {
            refreshInternal("capture-routed")
        }
    }

    // ---- core decision loop -------------------------------------------------------------

    private fun refreshInternal(reason: String, keepOutputOnFallback: Boolean = false) {
        val allowed = bluetoothAllowed()
        lastBluetoothAllowed = allowed
        val inv = audio.inventory()
        entries = inv
        allOptions = entries.map { it.option }

        // Track Bluetooth presence so a headset that (re)connects gets a fresh SCO attempt.
        val btKeys = entries.filter { it.option.bluetooth }.map { it.option.key }.toSet()
        if (!knownInitialised) {
            knownInitialised = true
            knownBluetoothKeys = btKeys
        } else {
            val newlyConnected = btKeys - knownBluetoothKeys
            if (newlyConnected.isNotEmpty()) {
                failedBluetoothKeys.removeAll(newlyConnected)
                failureAttempts.keys.removeAll(newlyConnected)
                newlyConnected.forEach { cancelCooldown(it) }
                // A freshly (re)connected Bluetooth key is new ground truth: do not keep the
                // "stale input inventory from the dropped link" guard for it.
                dropRetryAwaitingEvidence = false
            }
            knownBluetoothKeys = btKeys
        }

        var guard = 0
        while (guard++ < MAX_DECISION_LOOPS) {
            val resolution = MicSelectionPolicy.resolve(
                savedKey = store.load(),
                devices = allOptions,
                bluetoothAllowed = allowed,
                unusableKeys = failedBluetoothKeys,
            )
            updateSnapshot(resolution, allowed)
            val listener = attachedListener ?: return

            val chosen = resolution.chosen
            val wantsBluetooth = chosen != null && chosen.bluetooth &&
                resolution.forced && chosen.key !in failedBluetoothKeys

            if (!wantsBluetooth) {
                if (btRouteKey != null || legacyScoStarted) deactivateBluetoothRoute()
                val entry = chosen?.let { c -> entries.firstOrNull { it.option.key == c.key } }
                var preferred = if (resolution.forced) entry?.input else null
                var forced = preferred != null
                var label = when {
                    chosen == null -> "系统默认（无可用输入）"
                    !resolution.forced -> "自动（系统默认输入）"
                    resolution.auto -> "自动选择：${chosen.displayName}"
                    else -> "指定设备：${chosen.displayName}"
                }
                var notice = resolution.notice
                var selectedUnavailable = false
                if (resolution.forced && preferred == null) {
                    notice = listOfNotNull(notice, "所选麦克风当前不可用，使用系统默认输入设备。").joinToString(" ")
                    label = "系统默认（所选设备不可用）"
                    forced = false
                    preferred = null
                    selectedUnavailable = true
                }
                // Loudspeaker full duplex (built-in / default input) or a headset route: keep
                // the voice-communication chain and select the matching output device. A
                // Bluetooth fallback lands here, which is what turns the loudspeaker ON again
                // after a failed/pending SCO attempt (API < 31) or selects the loudspeaker
                // communication device (API 31+).
                applyCallAudioPath(
                    speakerphoneOn = CallAudioPathPolicy.speakerphoneOn(
                        kind = chosen?.kind,
                        deviceType = chosen?.type ?: 0,
                        bluetoothRoute = false,
                        bluetoothPending = false,
                    ),
                    // C: the fallback of a dropped-but-retryable SCO cycle only reroutes
                    // capture; the output path stays exactly as it was (legacy first attempt:
                    // earpiece, speakerphone already off). Never turn the loudspeaker on
                    // while an automatic retry is still pending; the final fallback (budget
                    // exhausted or a later timeout/error) passes false and turns it on.
                    keepCurrentOutput = keepOutputOnFallback,
                )
                emitLocked(
                    listener = listener,
                    resolution = resolution,
                    chosen = chosen,
                    forced = forced,
                    preferred = preferred,
                    routeLabel = label,
                    notice = notice,
                    bluetoothRoute = false,
                    pending = false,
                    noticeCode = noticeCodeOf(resolution, selectedUnavailable),
                )
                return
            }

            val target = chosen!!
            val targetKey = target.key
            if (btRouteKey != targetKey) {
                if (btRouteKey != null) deactivateBluetoothRoute()
                val keepSpeakerphone = retryKeepsSpeaker
                retryKeepsSpeaker = false
                startBluetoothRoute(targetKey, allowed, keepSpeakerphone)
                if (btRouteKey != targetKey) {
                    // Synchronous route failure: the key was recorded as failed (with cooldown),
                    // so the next loop iteration re-resolves to the non-Bluetooth fallback.
                    continue
                }
            }
            if (!btRouteReady && scoRouteReady(targetKey)) {
                btRouteReady = true
                cancelBtTimers()
                // Ground truth that THIS key's link was actually up (whether proven by the
                // CONNECTED broadcast or by the live AudioRecord routed-device match). Only a
                // later DISCONNECTED for an established link is a drop; scoConnectedKey is
                // cleared on deactivate / when a new attempt starts.
                scoConnectedKey = targetKey
                // SCO is proven live: leave the failure cooldown, but do NOT reset the per-call
                // attempt budget (M1). A route that becomes ready and immediately drops again
                // must not loop forever: every reconnect is one of the maxAttempts per key per
                // call. Only a manual select / newly connected key / new call re-arms the budget.
                markRouteReady(targetKey)
                // L1: the failure token belongs to the failed attempt that has just recovered.
                // Keeping it would label later unrelated rebuilds as route failures.
                lastRouteFailReason = ""
            }
            val entry = entries.firstOrNull { it.option.key == targetKey }
            if (btRouteReady) {
                // Bluetooth SCO is live. Keep the pre-call audio state saved, then apply the
                // API-specific ready action through BluetoothAudioRoute:
                //  - API 31+: only ensure MODE_IN_COMMUNICATION. NEVER call
                //    setSpeakerphoneOn(false) here: it is deprecated on 12+, represented via
                //    communication-device selection (false clears it) and would undo the
                //    setCommunicationDevice(bt) that selected this headset (H5).
                //  - API < 31: legacy mode + speakerphone off (startBluetoothSco already ran).
                saveCallAudioStateIfNeeded()
                bluetoothRoute.onBluetoothRouteReady()
                val routeLabel = if (api31) {
                    "蓝牙 SCO 路由（setCommunicationDevice）"
                } else {
                    "蓝牙 SCO 路由（startBluetoothSco）"
                }
                emitLocked(
                    listener = listener,
                    resolution = resolution,
                    chosen = target,
                    forced = true,
                    preferred = entry?.input,
                    routeLabel = routeLabel,
                    notice = resolution.notice,
                    bluetoothRoute = true,
                    pending = false,
                    noticeCode = noticeCodeOf(resolution),
                )
                return
            }
            // SCO still connecting. Keep an already-running capture on its previous route
            // until SCO is ready; when nothing was emitted yet (attach with Bluetooth chosen)
            // or the user just picked this headset, start on the system default meanwhile.
            if (lastEmitted == null || lastEmitted?.deviceKey != targetKey) {
                // Capture still runs on the system-default input while SCO connects. API 31+:
                // the communication device is already the Bluetooth headset; only ensure the
                // voice-communication mode and do NOT touch isSpeakerphoneOn. API < 31 this
                // pending tick also never touches isSpeakerphoneOn: a first attempt has
                // already turned it off in enterLegacySco() (8a46d9b behaviour; turning it on
                // while legacy SCO is pending is suspected to abort the SCO link on Android 11
                // and made every new call time out and fall back), while an AUTOMATIC retry
                // after a fallback keeps the loudspeaker the user is already listening to
                // (H1) until onBluetoothRouteReady() sees SCO really live.
                saveCallAudioStateIfNeeded()
                bluetoothRoute.onBluetoothPending()
                emitLocked(
                    listener = listener,
                    resolution = resolution,
                    chosen = target,
                    forced = false,
                    preferred = null,
                    routeLabel = "正在连接蓝牙耳机麦克风…",
                    notice = resolution.notice,
                    bluetoothRoute = false,
                    pending = true,
                    noticeCode = noticeCodeOf(resolution),
                )
            }
            return
        }
        // Defensive: the decision loop always returns above; this keeps attach non-null.
        val resolution = MicSelectionPolicy.resolve(store.load(), allOptions, allowed, failedBluetoothKeys)
        attachedListener?.let { listener ->
            emitLocked(
                listener = listener,
                resolution = resolution,
                chosen = resolution.chosen,
                forced = false,
                preferred = null,
                routeLabel = "系统默认（路由回退）",
                notice = resolution.notice,
                bluetoothRoute = false,
                pending = false,
                noticeCode = noticeCodeOf(resolution),
            )
        }
    }

    /** Stable ASCII notice code for diagnostics (never the Chinese text with device names). */
    private fun noticeCodeOf(resolution: MicResolution, selectedUnavailable: Boolean = false): String = when {
        !lastPersistOk -> "persist-failed"
        selectedUnavailable -> "selected-device-unavailable"
        resolution.fallbackReason == MicFallbackReason.BLUETOOTH_PERMISSION_MISSING -> "bt-permission-missing"
        resolution.fallbackReason == MicFallbackReason.BLUETOOTH_ROUTE_FAILED -> "bt-sco-route-failed"
        resolution.fallbackReason == MicFallbackReason.SAVED_DEVICE_UNAVAILABLE -> "saved-device-unavailable"
        resolution.chosen == null -> "no-input"
        resolution.bluetoothDegraded -> "bt-permission-missing"
        resolution.auto && resolution.notice != null -> "bt-sco-route-failed"
        resolution.notice != null -> "route-fallback"
        else -> ""
    }

    private fun updateSnapshot(resolution: MicResolution, allowed: Boolean) {
        val savedKey = resolution.selectionKey
        val savedLabel = if (MicSelectionCodec.isAuto(savedKey)) {
            null
        } else {
            allOptions.firstOrNull { it.key == savedKey }?.displayName
        }
        val notices = ArrayList<String>(2)
        resolution.notice?.let { notices += it }
        if (!lastPersistOk) notices += PERSIST_NOTICE
        onSnapshot(
            MicUiSnapshot(
                selection = savedKey,
                devices = resolution.selectable,
                savedDeviceLabel = savedLabel,
                bluetoothAllowed = allowed,
                bluetoothPermissionRequired = api31,
                notice = notices.takeIf { it.isNotEmpty() }?.joinToString(" "),
            ),
        )
    }

    private fun emitLocked(
        listener: MicRouteListener,
        resolution: MicResolution,
        chosen: MicDeviceOption?,
        forced: Boolean,
        preferred: RouteDeviceRef?,
        routeLabel: String,
        notice: String?,
        bluetoothRoute: Boolean,
        pending: Boolean,
        noticeCode: String = "",
    ): MicRouteUpdate {
        // A bounded automatic retry is pending while a failed Bluetooth key still present in
        // the inventory is in its cooldown and its per-call attempt budget is not exhausted.
        val bluetoothRetryPending = cooldownTokens.keys.any { key ->
            (failureAttempts[key] ?: 0) < retryPolicy.maxAttempts &&
                entries.any { it.option.key == key && it.option.bluetooth }
        }
        val candidate = MicRouteUpdate(
            revision = 0L,
            restartRevision = 0L,
            selectionKey = resolution.selectionKey,
            deviceKey = chosen?.key ?: "",
            deviceName = chosen?.displayName ?: "",
            deviceType = chosen?.type ?: 0,
            devices = allOptions,
            forced = forced,
            preferredDevice = preferred,
            routeLabel = routeLabel,
            notice = notice,
            bluetoothRoute = bluetoothRoute,
            bluetoothPending = pending,
            bluetoothRetryPending = bluetoothRetryPending,
            preferCommunicationSource = CallAudioPathPolicy.preferCommunicationSource(
                bluetoothRoute = bluetoothRoute,
                bluetoothPending = pending,
            ),
            aecRequired = CallAudioPathPolicy.echoCancellationRequired(
                kind = chosen?.kind,
                deviceType = chosen?.type ?: 0,
                bluetoothRoute = bluetoothRoute,
                bluetoothPending = pending,
            ),
            // C: "SCO is live" is itself part of the capture target identity. A pending→ready
            // transition must rebuild even when preferredDevice is still null (SCO CONNECTED
            // broadcast arrived before the SCO input appeared in the inventory), otherwise the
            // capture stays on the built-in microphone forever.
            scoReady = bluetoothRoute && !pending,
            noticeCode = noticeCode,
            routeFailReason = lastRouteFailReason,
            lastRouteFailure = lastRouteFailure,
            lastRouteFailureAt = lastRouteFailureAt,
        )
        val previous = lastEmitted
        if (previous != null && sameContent(previous, candidate) && !forceNotifySameContent) return previous
        // Rebuild ONLY when the actual AudioRecord input target changes: preferred device
        // identity, source preference, AEC requirement or SCO readiness. Labels, forced flags
        // and pending/route display flags alone never restart capture.
        // M3: compare the EFFECTIVE candidate plan, not raw flags. With aecRequired=true both
        // the Bluetooth-pending target and the built-in fallback plan VOICE_COMMUNICATION first
        // with the same rate list, so preferCommunicationSource alone must not restart capture.
        val restart = previous == null ||
            !samePreferred(previous.preferredDevice, preferred) ||
            previous.effectiveCommunicationPreference != candidate.effectiveCommunicationPreference ||
            previous.aecRequired != candidate.aecRequired ||
            previous.scoReady != candidate.scoReady
        revision += 1
        if (restart) restartRevision += 1
        val update = candidate.copy(revision = revision, restartRevision = restartRevision)
        lastEmitted = update
        listener.onMicRouteChanged(update)
        return update
    }

    private fun sameContent(a: MicRouteUpdate, b: MicRouteUpdate): Boolean =
        a.selectionKey == b.selectionKey &&
            a.deviceKey == b.deviceKey &&
            a.deviceName == b.deviceName &&
            a.deviceType == b.deviceType &&
            a.devices == b.devices &&
            a.forced == b.forced &&
            a.routeLabel == b.routeLabel &&
            a.notice == b.notice &&
            a.bluetoothRoute == b.bluetoothRoute &&
            a.bluetoothPending == b.bluetoothPending &&
            a.bluetoothRetryPending == b.bluetoothRetryPending &&
            a.preferCommunicationSource == b.preferCommunicationSource &&
            a.aecRequired == b.aecRequired &&
            a.scoReady == b.scoReady &&
            a.noticeCode == b.noticeCode &&
            a.routeFailReason == b.routeFailReason &&
            a.lastRouteFailure == b.lastRouteFailure &&
            a.lastRouteFailureAt == b.lastRouteFailureAt &&
            samePreferred(a.preferredDevice, b.preferredDevice)

    private fun samePreferred(a: RouteDeviceRef?, b: RouteDeviceRef?): Boolean {
        if (a === b) return true
        if (a == null || b == null) return false
        return a.id == b.id && a.type == b.type && a.address == b.address && a.productName == b.productName
    }

    private fun fallbackUpdate(): MicRouteUpdate = lastEmitted ?: MicRouteUpdate(
        revision = 0L,
        restartRevision = 0L,
        selectionKey = MicSelectionCodec.AUTO,
        deviceKey = "",
        deviceName = "",
        deviceType = 0,
        devices = emptyList(),
        forced = false,
        preferredDevice = null,
        routeLabel = "系统默认（无可用输入）",
        notice = MicSelectionPolicy.NOTICE_NO_INPUT,
        bluetoothRoute = false,
        bluetoothPending = false,
        preferCommunicationSource = false,
    )

    // ---- Bluetooth SCO / communication-device routing --------------------------------

    private fun isApi31(): Boolean = api31

    private fun startBluetoothRoute(
        key: String,
        bluetoothAllowedNow: Boolean,
        keepSpeakerphone: Boolean = false,
    ) {
        cancelBtTimers()
        btRouteKey = key
        btRouteReady = false
        // A new attempt has not been CONNECTED yet: any earlier CONNECTED evidence for this or
        // another key must not turn its initial DISCONNECTED broadcast into a "drop".
        scoConnectedKey = null
        btAttempts = 0
        if (!bluetoothAllowedNow) {
            failBluetoothRouteNow(key, "bt-permission")
            return
        }
        if (isApi31()) {
            trySetCommunicationDevice(key)
        } else {
            enterLegacySco(keepSpeakerphone)
        }
        if (btRouteKey == key) scheduleBtTimeout(key)
    }

    /** API 31+: select the Bluetooth SCO / BLE device as the communication device. */
    private fun trySetCommunicationDevice(key: String) {
        val entry = entries.firstOrNull { it.option.key == key }
        val device = entry?.output ?: entry?.input
        if (device == null) {
            scheduleBtRetry(key, api31 = true)
            return
        }
        // A (first-attempt ordering, API 31+): a communication-device selection is only
        // honoured while THIS app owns the audio mode (MODE_IN_COMMUNICATION). On a fresh call
        // `attach` used to call setCommunicationDevice() while the mode was still NORMAL (the
        // pending tick set the mode only afterwards), so the first selection could be rejected
        // / inactive and the first attempt burned its 400 ms retries waiting for the mode and
        // active-recording state to settle. Enter the communication mode FIRST (saving the
        // pre-call audio state for restore at detach), then select the device.
        // onBluetoothPending() on API 31+ only sets the mode and NEVER touches the speakerphone.
        saveCallAudioStateIfNeeded()
        bluetoothRoute.onBluetoothPending()
        val ok = bluetoothRoute.selectCommunicationDevice(device)
        if (ok) {
            // setCommunicationDevice() returning true only means the request was accepted.
            // SCO is NOT ready yet: wait for the SCO input to appear (AudioDeviceCallback),
            // a SCO CONNECTED broadcast, or a matching routedDevice (scoRouteReady).
            btAttempts = 0
            cancelBtRetry()
        } else {
            btAttempts++
            if (btAttempts <= MAX_BT_ATTEMPTS) {
                scheduleBtRetry(key, api31 = true)
            } else {
                failBluetoothRouteNow(key, "comm-device-rejected")
            }
        }
    }

    /**
     * API 26–30: legacy SCO setup (mode + speakerphone off + startBluetoothSco).
     * [keepSpeakerphone] = true for an automatic retry while the loudspeaker fallback is
     * already audible (H1): only mode + startBluetoothSco run, the current speakerphone state
     * is preserved until [BluetoothAudioRoute.onBluetoothRouteReady] sees SCO really ready.
     */
    private fun enterLegacySco(keepSpeakerphone: Boolean = false) {
        saveCallAudioStateIfNeeded()
        if (bluetoothRoute.enterLegacySco(keepSpeakerphone)) {
            legacyScoStarted = true
        } else {
            failBluetoothRouteNow(btRouteKey, "sco-start-failed")
        }
    }

    /**
     * Ground-truth Bluetooth route readiness (API 31+ and legacy alike): the SCO CONNECTED
     * broadcast arrived for this route or the live AudioRecord reports the target as its routed
     * device. SCO input inventory presence is only a candidate / pre-warm signal and is never
     * readiness on its own (it precedes the link during legacy connect and can linger after a
     * dropped link).
     */
    private fun scoRouteReady(key: String): Boolean {
        val inputPresent = entries.any { it.option.key == key && it.input != null }
        if (dropRetryAwaitingEvidence) {
            // C: an input entry for the same key that survived the drop belongs to the DEAD
            // link. It stops being stale once it disappears; only a fresh CONNECTED broadcast
            // or a routed-device match counts as readiness while it is still listed.
            if (!inputPresent) dropRetryAwaitingEvidence = false
            val broadcast = scoConnectedKey == key
            val routed = lastCaptureRoutedKey == key
            if (!broadcast && !routed) return false
        }
        return ScoReadiness.isReady(
            targetKey = key,
            scoConnectedBroadcast = scoConnectedKey == key,
            routedMatchesTarget = lastCaptureRoutedKey == key,
        )
    }

    /** Records one failed SCO attempt and arms a bounded cooldown retry. */
    private fun recordFailure(key: String, reason: String) {
        val attempt = (failureAttempts[key] ?: 0) + 1
        failureAttempts[key] = attempt
        failedBluetoothKeys += key
        cancelCooldown(key)
        val token = if (attempt < retryPolicy.maxAttempts) {
            "$reason-$attempt-of-${retryPolicy.maxAttempts}"
        } else {
            "$reason-$attempt-exhausted"
        }
        lastRouteFailReason = token
        // A: keep an independent per-call history of the most recent failure; it survives the
        // L1 reset of lastRouteFailReason when the route becomes ready.
        lastRouteFailure = token
        lastRouteFailureAt = clock()
        if (attempt < retryPolicy.maxAttempts) {
            // A failed first attempt is re-tried sooner (1.0 s default) so the fallback
            // window stays short; later retries keep the longer cooldown.
            val delayMs = if (attempt == 1) retryPolicy.firstCooldownMs else retryPolicy.cooldownMs
            cooldownTokens[key] = scheduler.postDelayed(delayMs) {
                cooldownTokens.remove(key)
                if (attachedListener == null) return@postDelayed
                if ((failureAttempts[key] ?: 0) >= retryPolicy.maxAttempts) return@postDelayed
                failedBluetoothKeys.remove(key)
                // H1: an automatic retry must not change the audio path that is already in
                // effect. After a timeout/error fallback that path is the loudspeaker (kept
                // on until ready); after a dropped READY link the quiet fallback kept the
                // earpiece (kept off until ready). Legacy SCO on this retry only re-enters
                // the communication mode and restarts SCO: it never calls setSpeakerphoneOn.
                retryKeepsSpeaker = true
                try {
                    refreshInternal("bt-cooldown-elapsed")
                } finally {
                    retryKeepsSpeaker = false
                }
            }
        }
        // else: automatic attempts exhausted for this call: stay excluded until the user
        // re-selects (select clears failures) or the headset reconnects.
    }

    /**
     * M1: the SCO route became ready. Leave the failed/excluded set and drop any cooldown, but
     * KEEP [failureAttempts] so the per-call attempt budget survives a ready→drop cycle (a
     * reconnect after a drop is still one of the maxAttempts for this key in this call).
     */
    private fun markRouteReady(key: String) {
        failedBluetoothKeys.remove(key)
        cancelCooldown(key)
        dropRetryAwaitingEvidence = false
    }

    private fun clearFailures() {
        failedBluetoothKeys.clear()
        failureAttempts.clear()
        retryKeepsSpeaker = false
        dropRetryAwaitingEvidence = false
        cooldownTokens.keys.toList().forEach { cancelCooldown(it) }
    }

    private fun cancelCooldown(key: String) {
        cooldownTokens.remove(key)?.let { scheduler.cancel(it) }
    }

    /**
     * Marks the pending/ready Bluetooth key as failed and recomputes the fallback
     * (timeout / SCO error / dropped READY link).
     *
     * [keepOutputOnFallback] = true for a dropped READY link: the non-Bluetooth fallback keeps
     * the currently active output path (no setSpeakerphoneOn call) while an automatic retry is
     * still available. The final fallback (attempt budget exhausted, or a timeout/error of a
     * later attempt) does not set it, so the built-in route turns the loudspeaker on.
     */
    private fun failBluetoothRoute(reason: String, keepOutputOnFallback: Boolean = false) {
        val key = btRouteKey ?: return
        val attempt = (failureAttempts[key] ?: 0) + 1
        recordFailure(key, reason)
        deactivateBluetoothRoute()
        val retryAvailable = attempt < retryPolicy.maxAttempts
        if (reason != "sco-dropped" || !retryAvailable) dropRetryAwaitingEvidence = false
        refreshInternal("bt-route-failed", keepOutputOnFallback = keepOutputOnFallback && retryAvailable)
    }

    /** Synchronous start failure: record with cooldown and tear down so the loop can fall back. */
    private fun failBluetoothRouteNow(key: String?, reason: String) {
        if (key != null) recordFailure(key, reason)
        deactivateBluetoothRoute()
        // A synchronous start failure is a real failure of this attempt, not a dropped-link
        // retry: the next attempt accepts ordinary breadth of evidence again.
        dropRetryAwaitingEvidence = false
    }

    /**
     * Tears down the Bluetooth route we established (SCO / communication device). It does NOT
     * restore the call audio mode / speakerphone: the caller either applies the next route's
     * path ([applyCallAudioPath] from refreshInternal) or, at detach, restores the state saved
     * before this call touched anything ([restoreCallAudioState]).
     */
    private fun deactivateBluetoothRoute() {
        cancelBtTimers()
        bluetoothRoute.deactivate(
            hadCommunicationRoute = btRouteKey != null,
            legacyScoStarted = legacyScoStarted,
        )
        legacyScoStarted = false
        btRouteKey = null
        btRouteReady = false
        scoConnectedKey = null
        // L3: the last ground-truth routed key belongs to the BT route we just tore down. Keeping
        // it would let scoRouteReady() report routedMatchesTarget == true after SCO dropped/failed.
        lastCaptureRoutedKey = null
        btAttempts = 0
    }

    /**
     * Puts the call in the voice-communication path and selects the output device matching the
     * capture route: MODE_IN_COMMUNICATION + speakerphone for the built-in loudspeaker
     * full-duplex route, speakerphone off for wired / USB-headset / Bluetooth SCO headsets.
     * The original mode / speakerphone state is remembered once per call and restored at detach.
     * Any OEM rejection is ignored: capture still prefers the communication source.
     */
    private fun applyCallAudioPath(speakerphoneOn: Boolean, keepCurrentOutput: Boolean = false) {
        saveCallAudioStateIfNeeded()
        try {
            if (audio.audioMode != CallAudioPathPolicy.MODE_IN_COMMUNICATION) {
                audio.setMode(CallAudioPathPolicy.MODE_IN_COMMUNICATION)
            }
        } catch (_: Exception) {
            // ignore: some OEM builds reject mode changes
        }
        if (keepCurrentOutput) return
        try {
            audio.setSpeakerphoneOn(speakerphoneOn)
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun saveCallAudioStateIfNeeded() {
        if (savedAudioMode == null) savedAudioMode = audio.audioMode
        if (savedSpeakerphone == null) savedSpeakerphone = audio.speakerphoneActive
    }

    /** Restores the AudioManager mode / speakerphone saved before this call changed them. */
    private fun restoreCallAudioState() {
        savedAudioMode?.let {
            try {
                audio.setMode(it)
            } catch (_: Exception) {
                // ignore
            }
        }
        savedSpeakerphone?.let {
            try {
                audio.setSpeakerphoneOn(it)
            } catch (_: Exception) {
                // ignore
            }
        }
        savedAudioMode = null
        savedSpeakerphone = null
    }

    private fun scheduleBtRetry(key: String, api31: Boolean) {
        cancelBtRetry()
        val token = scheduler.postDelayed(BT_RETRY_DELAY_MS) {
            btRetryToken = null
            if (attachedListener == null || btRouteKey != key || btRouteReady) return@postDelayed
            if (api31) trySetCommunicationDevice(key) else enterLegacySco()
            if (attachedListener == null) return@postDelayed
            if (btRouteKey == key) {
                refreshInternal("bt-retry")
            } else {
                // The attempt exhausted its synchronous retries and tore the route down:
                // publish the built-in fallback immediately (never wait for another event).
                refreshInternal("bt-route-failed")
            }
        }
        btRetryToken = token
    }

    private fun scheduleBtTimeout(key: String) {
        cancelBtTimeout()
        val token = scheduler.postDelayed(retryPolicy.timeoutMs) {
            btTimeoutToken = null
            if (attachedListener == null || btRouteKey != key || btRouteReady) return@postDelayed
            failBluetoothRoute("sco-timeout")
        }
        btTimeoutToken = token
    }

    private fun cancelBtRetry() {
        btRetryToken?.let { scheduler.cancel(it) }
        btRetryToken = null
    }

    private fun cancelBtTimeout() {
        btTimeoutToken?.let { scheduler.cancel(it) }
        btTimeoutToken = null
    }

    private fun cancelBtTimers() {
        cancelBtRetry()
        cancelBtTimeout()
    }

    private companion object {
        const val MAX_BT_ATTEMPTS = 4
        const val BT_RETRY_DELAY_MS = 400L
        const val MAX_DECISION_LOOPS = 3
        const val PERSIST_NOTICE = "加密存储写入失败：麦克风选择仅在本次运行中生效，重启应用后可能恢复为之前的设置。"
    }
}
