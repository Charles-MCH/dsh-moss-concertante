package com.mossconcertante.audio

import android.media.AudioDeviceInfo

/**
 * Android implementation of [CaptureUnit]: one [AudioCapture] (one AudioRecord + its
 * URGENT_AUDIO read thread) bound to a [CaptureTarget].
 *
 * Created and started on the capture-control thread by [CaptureEngine] (never on the main
 * thread). The preferred device is resolved by the caller-supplied [resolvePreferredDevice]
 * at creation time; frames are forwarded with their monotonic production timestamp to the
 * engine's per-unit callbacks, which post them onto the control thread.
 */
class AndroidCaptureUnit(
    override val target: CaptureTarget,
    private val diagnostics: CaptureDiagnosticsRecorder,
    private val resolvePreferredDevice: (CaptureTarget) -> AudioDeviceInfo?,
    private val callbacks: CaptureUnitCallbacks,
    private val clock: () -> Long,
    private val onRoutedDeviceChanged: (() -> Unit)? = null,
    /** AudioManager.getProperty(PROPERTY_OUTPUT_SAMPLE_RATE) snapshot (diagnostic only). */
    private val outputSampleRate: Int = 0,
    /** Diagnostic-only uplink mute probe (see AudioCapture.isUplinkMuted); never gates capture. */
    private val isUplinkMuted: () -> Boolean = { false },
) : CaptureUnit {
    private val preferredDevice: AudioDeviceInfo? = resolvePreferredDevice(target)

    private val capture = AudioCapture(
        preferredDevice = preferredDevice,
        // N1: M3 normalized CaptureTarget.preferCommunicationSource to false for every
        // AEC-required route (every real SCO route is AEC-required), which also disabled the
        // SCO bandwidth probe inside AudioCapture. That constructor flag is BOTH the source
        // preference (plan(true,true) == plan(false,true) for an AEC target) and the probe's
        // enable gate, so pass the effective probe enablement (ready SCO or effective comm
        // preference). Built-in AEC routes stay false: no extra per-frame getRoutedDevice().
        preferCommunicationSource = target.scoBandwidthProbeEnabled,
        aecRequired = target.aecRequired,
        // Non-blocking uplink enqueue (MossWebSocket.enqueueAudioFrame) only: no encoding,
        // no JSON, no WebSocket send on the capture read thread.
        sink = { pcm ->
            callbacks.onFrame(this, pcm, clock())
            true
        },
        diagnostics = diagnostics,
        onUnrecoverable = { message -> callbacks.onFailed(this, message) },
        onRoutedDeviceChanged = onRoutedDeviceChanged,
        onRecordConfigChanged = { source, rate -> callbacks.onConfigChanged(this, source, rate) },
        clock = clock,
        outputSampleRate = outputSampleRate,
        isUplinkMuted = isUplinkMuted,
    )

    override fun start() {
        capture.start()
    }

    override fun stop() {
        capture.stop()
    }

    /** Diagnostic: AudioRecord.getRoutedDevice() of the live capture, or null. */
    fun currentRoutedDevice(): AudioDeviceInfo? = capture.currentRoutedDevice()

    /** L2b: actual source/rate of this unit's live record (engine switch bookkeeping). */
    override fun actualConfig(): CaptureRecordConfig? = capture.currentRecordConfig()

    /**
     * Input device this record is actually routed to, captured per unit (L2a). Used by the
     * engine to verify a make-before-break candidate reached the preferred target (H5) and to
     * record the routed device of THIS rebuild. Null when the framework cannot report it.
     */
    override fun routedDevice(): RoutedDevice? = capture.currentRoutedDevice()?.let {
        RoutedDevice(it.type, it.id)
    }

    override fun routedDeviceId(): Int? = capture.currentRoutedDevice()?.id

    /** L6: engine role switch — only the current producer publishes the shared diagnostics. */
    override fun setProducerActive(active: Boolean) {
        capture.setProducerDiagnosticsActive(active)
    }

    /** L6: identity of this unit's latest AudioRecord (published when it becomes producer). */
    override fun diagnosticsIdentity(): CaptureProducerIdentity? = capture.currentProducerIdentity()

    /** True when setPreferredDevice accepted the target device for the current record. */
    val preferredDeviceAccepted: Boolean get() = capture.preferredDeviceAccepted
}
