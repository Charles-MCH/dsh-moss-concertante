package com.mossconcertante.audio

import android.annotation.SuppressLint
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import com.mossconcertante.protocol.Protocol
import kotlin.math.roundToInt

class AudioCaptureException(message: String) : Exception(message)

/**
 * Microphone capture: 16 kHz mono PCM16LE, emitted as fixed 640-byte (20 ms) frames.
 *
 * Capture strategy (§10.2):
 *  1. Prefer real 16 kHz with the source ordered by [CaptureConfigPlanner]
 *     (VOICE_COMMUNICATION first for Bluetooth SCO and built-in speaker full duplex;
 *     VOICE_RECOGNITION first for headset routes). The explicit AcousticEchoCanceler is
 *     created and verified via getEnabled() BEFORE startRecording(); on a route that needs
 *     echo cancellation an unverified effect on a non-VOICE_COMMUNICATION fallback candidate
 *     skips it in favour of the next VOICE_COMMUNICATION candidate ([AecPolicy]).
 *  2. If the preferred rate/source combination is unsupported, try the remaining sources and
 *     then device-supported rates (48000, 44100, 32000, 24000, 8000) and resample to 16 kHz
 *     in software (averaging decimation for integer ratios, streaming linear interpolation
 *     otherwise).
 *  3. The read thread is URGENT_AUDIO priority and does ONLY: read -> (resample) -> chunker ->
 *     non-blocking sink. No encoding / JSON / WebSocket work happens on it. A sink returning
 *     false means the uplink dropped that frame; capture never waits for the network.
 *  4. The AudioRecord buffer is sized for ~300 ms (CaptureBufferPolicy), overruns are sampled
 *     from the framework counter when the build exposes one (getMetrics bundle / reflective
 *     getOverrunCount; public SDKs expose none) plus our own guaranteed-wrap read-gap counter,
 *     and read errors are recovered in-place with backoff and a fresh AudioRecord
 *     (ReadErrorPolicy) instead of ending the call.
 *  5. stop() lets the read thread drain still-buffered samples, then flushes the chunker's
 *     short even remainder (<= 640 B) to the sink before releasing the record.
 *
 * [start] and [stop] block and are called from the capture-control thread (never the main
 * thread), see CaptureEngine / AndroidCaptureUnit.
 */
class AudioCapture(
    private val preferredDevice: AudioDeviceInfo?,
    private val preferCommunicationSource: Boolean,
    /** Built-in speaker full-duplex route: echo cancellation is required for this input. */
    private val aecRequired: Boolean = false,
    /** Non-blocking enqueue. Invoked only on the capture read thread; every frame is a fresh array. */
    private val sink: (ByteArray) -> Boolean,
    private val diagnostics: CaptureDiagnosticsRecorder,
    /** Read-error retry budget exhausted: the owning unit reports failure to the capture engine. */
    private val onUnrecoverable: (String) -> Unit,
    /** Called on the main thread when the framework re-routes the live AudioRecord input. */
    private val onRoutedDeviceChanged: (() -> Unit)? = null,
    /**
     * L2b: invoked synchronously on the thread that just started a record (control thread at
     * initial start, read thread during an in-thread rebuild) with the ACTUAL source/rate of
     * the new record. The unit forwards it to the capture engine so an in-thread rebuild no
     * longer leaves the engine's notion of the current record stale for later switch records.
     */
    private val onRecordConfigChanged: ((source: Int, rate: Int) -> Unit)? = null,
    private val clock: () -> Long = { SystemClock.elapsedRealtime() },
    /** AudioManager.getProperty(PROPERTY_OUTPUT_SAMPLE_RATE) snapshot (diagnostic only). */
    private val outputSampleRate: Int = 0,
    /**
     * Diagnostic-only probe: true while the uplink gate is muted (explicit local mute or Host
     * effective mute). It NEVER gates AudioRecord: capture keeps running so unmute is instant and
     * no rebuild hole/open-loss can occur. Muted samples are still read, resampled, chunked and
     * dropped inside UplinkPipeline.enqueue before queue/seq/encode/send. The probe only feeds
     * `CaptureDiagnostics.mutedWhileCapturing*` so diagnostics/UI can show the truth.
     */
    private val isUplinkMuted: () -> Boolean = { false },
) {
    private class AecSetup(
        val effect: AcousticEchoCanceler?,
        val available: Boolean,
        val requested: Boolean,
        val enabled: Boolean,
        val sessionId: Int,
    )

    private class RecordState(
        val record: AudioRecord,
        val actualRate: Int,
        val source: Int,
        val configIndex: Int,
        val startedAtMs: Long,
        val bufferBytes: Int,
        val accepted: Boolean,
        val aec: AcousticEchoCanceler?,
        val routingListener: AudioRecord.OnRoutingChangedListener?,
    ) {
        var firstFrameSeen: Boolean = false
    }

    private class PendingInternalRebuild(
        val reason: String,
        val prevRoute: String,
        val stopDurationMs: Long,
        val startDurationMs: Long,
        val startAtMs: Long,
        val lastFrameAtMs: Long,
    )

    private val configs: List<CaptureRecordConfig> =
        CaptureConfigPlanner.plan(preferCommunicationSource, aecRequired)

    @Volatile
    private var running = false
    private var thread: Thread? = null

    @Volatile
    private var recordState: RecordState? = null

    /**
     * L6: only the unit that is the engine's CURRENT producer may write the shared
     * (wire) diagnostics snapshot. A make-before-break candidate is started inactive so its
     * record start / routing / read / overrun callbacks cannot overwrite the live producer's
     * source / rate / routed / AEC identity while both AudioRecords overlap.
     */
    @Volatile
    private var producerDiagnosticsActive = true

    /**
     * L6: identity of this capture's latest AudioRecord, kept regardless of the active role so
     * the engine can publish it at the moment this unit actually becomes the producer.
     */
    @Volatile
    private var producerIdentity: CaptureProducerIdentity? = null

    /** L6: engine role switch (current producer vs make-before-break candidate). */
    fun setProducerDiagnosticsActive(active: Boolean) {
        producerDiagnosticsActive = active
    }

    /** L6: identity of this capture's latest record (source/rate/routed/AEC/start latency). */
    fun currentProducerIdentity(): CaptureProducerIdentity? = producerIdentity

    /** Actual capture rate in use (16000, or the fallback rate before resampling). */
    @Volatile
    var captureRate: Int = 0
        private set

    /** Diagnostic only; never used for protocol decisions. */
    @Volatile
    var usedResampler: Boolean = false
        private set

    /** Diagnostic: whether AudioRecord.setPreferredDevice accepted the requested device. */
    @Volatile
    var preferredDeviceAccepted: Boolean = false
        private set

    private fun targetLabel(): String =
        (if (preferredDevice != null) "dev:${preferredDevice.id}/${preferredDevice.type}" else "system-default") +
            "|commSource=$preferCommunicationSource"

    /**
     * Best-effort framework overrun counter. Public Android SDKs (verified on API 35 stubs)
     * do not expose AudioRecord.getOverrunCount(); some builds expose the count in the
     * AudioRecord.getMetrics() bundle (key containing "overrun") and/or via a hidden
     * getOverrunCount() method. Returns -1 when unavailable (CaptureDiagnosticsRecorder then
     * keeps overrunCount = -1 and relies on its own overrunSuspected counter).
     */
    private fun readOverrunCount(rec: AudioRecord): Long {
        val method = hiddenOverrunMethod
        if (method != null) {
            try {
                val value = method.invoke(rec) as? Number
                if (value != null) return value.toLong()
            } catch (_: Throwable) {
                // hidden API blocked / signature changed
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val bundle = rec.metrics
                for (key in bundle.keySet()) {
                    if (key.contains("overrun", ignoreCase = true)) {
                        val value = bundle.get(key)
                        if (value is Number) return value.toLong()
                        if (value is String) value.toLongOrNull()?.let { return it }
                    }
                }
            } catch (_: Throwable) {
                // metrics unavailable
            }
        }
        return -1L
    }

    /**
     * Builds and starts the first AudioRecord on the calling (control) thread, then launches the
     * read thread. Throws [AudioCaptureException] with a user-safe message on failure.
     */
    fun start() {
        if (running) return
        val first = try {
            startFirstConfig()
        } catch (e: AudioCaptureException) {
            throw e
        } catch (e: SecurityException) {
            throw AudioCaptureException("缺少麦克风权限，无法开始采集")
        }
        if (first == null) {
            throw AudioCaptureException("无法初始化麦克风：设备不支持 PCM16 单声道采集（16 kHz 及回退采样率均失败）")
        }
        // H1: publish the initial RecordState BEFORE the read thread starts so the very first
        // record is visible to currentRoutedDevice()/stop()/releaseState() (rebuild-only
        // assignment was a regression: initial routing diagnostics and stop self-rescue failed).
        recordState = first
        running = true
        val t = Thread({ readLoop(first) }, "moss-capture")
        thread = t
        t.start()
    }

    /**
     * Stops capture: signals the read thread, waits for it to drain remaining buffered audio,
     * flush the chunker tail to the sink and release the AudioRecord/AEC. Idempotent.
     */
    fun stop() {
        running = false
        val t = thread
        thread = null
        if (t != null && t !== Thread.currentThread()) {
            try {
                t.join(STOP_JOIN_TIMEOUT_MS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            if (t.isAlive) {
                // Read is stuck: stopRecording unblocks it.
                try {
                    recordState?.record?.stop()
                } catch (_: Exception) {
                    // already stopped/released
                }
                try {
                    t.join(STOP_FORCE_JOIN_TIMEOUT_MS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
            if (t.isAlive) {
                // L5: NEVER release the AudioRecord from the caller while the read thread may
                // still be blocked inside read()/draining. Releasing the state is owned
                // exclusively by the read thread (its stop-path finally, or its own
                // in-thread rebuilds);
                // a concurrent release here would free the native object under a live read.
                // record.stop() above unblocks read(); if the thread is still alive it will
                // exit and release its state on its own. Record the timeout for diagnostics
                // and leave ownership with the read thread.
                diagnostics.setLastError(
                    "capture-stop-timeout: read thread alive after ${STOP_JOIN_TIMEOUT_MS + STOP_FORCE_JOIN_TIMEOUT_MS} ms; release deferred to read thread",
                )
            }
        }
        preferredDeviceAccepted = false
    }

    /** Diagnostic: the input device the audio framework is actually routing to. */
    fun currentRoutedDevice(): AudioDeviceInfo? {
        val rec = recordState?.record ?: return null
        return try {
            rec.routedDevice
        } catch (_: Exception) {
            null
        }
    }

    /** L2b: actual source/rate of the record this unit is currently using (null before start). */
    fun currentRecordConfig(): CaptureRecordConfig? {
        val st = recordState ?: return null
        return CaptureRecordConfig(st.actualRate, st.source)
    }

    // ---- record construction -----------------------------------------------------------------

    private fun startFirstConfig(): RecordState? {
        for (i in configs.indices) {
            val state = tryStartConfig(i)
            if (state != null) return state
        }
        return null
    }

    @SuppressLint("MissingPermission") // Caller (CallService) verifies RECORD_AUDIO before start().
    private fun tryStartConfig(configIndex: Int): RecordState? {
        val config = configs[configIndex]
        val minBuffer = try {
            AudioRecord.getMinBufferSize(
                config.requestedRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
        } catch (_: Exception) {
            AudioRecord.ERROR
        }
        if (minBuffer <= 0) return null
        val bufferBytes = CaptureBufferPolicy.bufferBytes(minBuffer, config.requestedRate)
        var built: AudioRecord? = null
        var effect: AcousticEchoCanceler? = null
        try {
            val rec = AudioRecord.Builder()
                .setAudioSource(config.source)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(config.requestedRate)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(bufferBytes)
                .build()
            built = rec
            var accepted = false
            if (preferredDevice != null) {
                // API 23+: set before startRecording() so the first buffer already comes from
                // the selected input device.
                accepted = try {
                    rec.setPreferredDevice(preferredDevice)
                } catch (_: Exception) {
                    false
                }
            }
            val actualRate = rec.sampleRate
            if (rec.state != AudioRecord.STATE_INITIALIZED || rec.channelCount != 1 || actualRate <= 0) {
                releaseQuietly(rec)
                return null
            }
            // Bind + enable the explicit AcousticEchoCanceler to THIS record's session before
            // the stream starts, then verify it through getEnabled() (the old code only
            // assigned enabled=true and discarded the result silently). The session id is
            // valid once the record is INITIALIZED.
            val aec = enableAec(rec)
            effect = aec.effect
            val aecVerified = AecPolicy.isExplicitlyVerified(aec.available, aec.requested, aec.enabled)
            if (AecPolicy.shouldFallbackToCommunicationSource(
                    echoCancellationRequired = aecRequired,
                    source = config.source,
                    explicitAecVerified = aecVerified,
                    communicationFallbackRemains = CaptureConfigPlanner.hasCommunicationSourceAfter(configs, configIndex),
                )
            ) {
                // Echo cancellation is required but the explicit effect did not verify on this
                // (ASR-friendly) source: skip the candidate so the next VOICE_COMMUNICATION
                // candidate can engage the platform's own AEC path.
                releaseEffect(effect)
                effect = null
                releaseQuietly(rec)
                return null
            }
            val startedAt = clock()
            try {
                rec.startRecording()
            } catch (e: SecurityException) {
                releaseEffect(effect)
                effect = null
                releaseQuietly(rec)
                throw AudioCaptureException("缺少麦克风权限，无法开始采集")
            } catch (_: Exception) {
                releaseEffect(effect)
                effect = null
                releaseQuietly(rec)
                return null
            }
            if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                releaseEffect(effect)
                effect = null
                releaseQuietly(rec)
                return null
            }
            // Re-read after startRecording(): some HALs reset the effect when the stream starts.
            val enabledAfterStart = readAecEnabled(effect)
            // M1: verification only BEFORE start is not enough — some HALs accept the effect
            // and then reset/disable it once the stream starts. If AEC is required, this is
            // still a non-VOICE_COMMUNICATION source, the effect is not verified after start
            // and a later VOICE_COMMUNICATION candidate remains, release this record/effect
            // and retry that candidate instead of keeping an active source with unverified AEC.
            if (AecStartGate.shouldRejectAfterStart(
                    echoCancellationRequired = aecRequired,
                    source = config.source,
                    available = aec.available,
                    requested = aec.requested,
                    enabledAfterStart = enabledAfterStart,
                    communicationFallbackRemains = CaptureConfigPlanner.hasCommunicationSourceAfter(configs, configIndex),
                    cleanup = object : AecCandidateCleanup {
                        override fun stopRecord() {
                            try {
                                rec.stop()
                            } catch (_: Exception) {
                                // ignore: already stopped
                            }
                        }

                        override fun releaseEffect() {
                            this@AudioCapture.releaseEffect(effect)
                            effect = null
                        }

                        override fun releaseRecord() {
                            this@AudioCapture.releaseQuietly(rec)
                            built = null
                        }
                    },
                )
            ) {
                return null
            }
            val listener = installRoutingListener(rec)
            val routed = try {
                rec.routedDevice
            } catch (_: Exception) {
                null
            }
            preferredDeviceAccepted = accepted
            captureRate = actualRate
            usedResampler = actualRate != Protocol.UPLINK_SAMPLE_RATE
            val identity = CaptureProducerIdentity(
                actualRate = actualRate,
                source = config.source,
                bufferBytes = bufferBytes,
                preferredAccepted = accepted,
                routedType = routed?.type ?: -1,
                routedId = routed?.id ?: -1,
                aecAvailable = aec.available,
                aecRequested = aec.requested,
                aecEnabled = enabledAfterStart,
                aecSessionId = aec.sessionId,
            )
            producerIdentity = identity
            // L6: an inactive candidate keeps its identity locally; only the current producer
            // publishes the shared wire snapshot (the engine activates it at switch-over).
            if (producerDiagnosticsActive) {
                diagnostics.onRecordStarted(
                    actualRate = actualRate,
                    source = config.source,
                    bufferBytes = bufferBytes,
                    preferredAccepted = accepted,
                    routedType = routed?.type ?: -1,
                    routedId = routed?.id ?: -1,
                    aecAvailable = aec.available,
                    aecRequested = aec.requested,
                    aecEnabled = enabledAfterStart,
                    aecSessionId = aec.sessionId,
                    outputSampleRate = outputSampleRate,
                )
            }
            // L2b: tell the owning unit/engine which ACTUAL source/rate this record uses, so an
            // in-thread rebuild (read-error / stall fallback) also updates the engine's
            // current record bookkeeping instead of leaving stale prevSource/prevRate behind.
            onRecordConfigChanged?.invoke(config.source, actualRate)
            return RecordState(rec, actualRate, config.source, configIndex, startedAt, bufferBytes, accepted, effect, listener)
        } catch (e: AudioCaptureException) {
            releaseEffect(effect)
            releaseQuietly(built)
            throw e
        } catch (_: SecurityException) {
            releaseEffect(effect)
            releaseQuietly(built)
            throw AudioCaptureException("缺少麦克风权限，无法开始采集")
        } catch (_: Exception) {
            releaseEffect(effect)
            releaseQuietly(built)
            return null
        }
    }

    private fun releaseQuietly(rec: AudioRecord?) {
        if (rec == null) return
        try {
            rec.release()
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun releaseEffect(effect: AcousticEchoCanceler?) {
        if (effect == null) return
        try {
            effect.release()
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun installRoutingListener(rec: AudioRecord): AudioRecord.OnRoutingChangedListener? = try {
        val listener = AudioRecord.OnRoutingChangedListener { changed ->
            if (changed === rec) {
                val routed = try {
                    changed.routedDevice
                } catch (_: Exception) {
                    null
                }
                if (routed != null) {
                    // L6: keep this unit's own identity fresh; only the active producer writes
                    // the shared wire snapshot (a candidate's routing callback must not replace it).
                    producerIdentity = producerIdentity?.copy(routedType = routed.type, routedId = routed.id)
                    if (producerDiagnosticsActive) diagnostics.onRoutedDevice(routed.type, routed.id)
                }
                onRoutedDeviceChanged?.invoke()
            }
        }
        rec.addOnRoutingChangedListener(listener, Handler(Looper.getMainLooper()))
        listener
    } catch (_: Exception) {
        null
    }

    private fun readAecEnabled(effect: AcousticEchoCanceler?): Boolean = try {
        effect?.enabled == true
    } catch (_: Exception) {
        false
    }

    /**
     * Creates the explicit AcousticEchoCanceler for the record's audio session and enables it.
     * `setEnabled(true)` is a silent no-op on some builds, so the result is verified through
     * getEnabled() (retrying the setter once). Failures are reported through [AecSetup] so the
     * caller can fall back to VOICE_COMMUNICATION and diagnostics can prove what happened.
     */
    private fun enableAec(rec: AudioRecord): AecSetup {
        val sessionId = try {
            rec.audioSessionId
        } catch (_: Exception) {
            -1
        }
        val available = try {
            AcousticEchoCanceler.isAvailable()
        } catch (_: Exception) {
            false
        }
        if (!available || sessionId <= 0) {
            return AecSetup(effect = null, available = available, requested = false, enabled = false, sessionId = sessionId)
        }
        var effect: AcousticEchoCanceler? = null
        try {
            effect = AcousticEchoCanceler.create(sessionId)
                ?: return AecSetup(effect = null, available = true, requested = true, enabled = false, sessionId = sessionId)
            effect.enabled = true
            if (!readAecEnabled(effect)) {
                // Some devices apply the first request asynchronously or drop it: retry once.
                try {
                    effect.enabled = true
                } catch (_: Exception) {
                    // handled by the verification below
                }
            }
            val enabled = readAecEnabled(effect)
            if (!enabled) releaseEffect(effect)
            return AecSetup(
                effect = if (enabled) effect else null,
                available = true,
                requested = true,
                enabled = enabled,
                sessionId = sessionId,
            )
        } catch (_: Exception) {
            releaseEffect(effect)
            return AecSetup(effect = null, available = true, requested = true, enabled = false, sessionId = sessionId)
        }
    }

    private fun releaseState(state: RecordState) {
        try {
            if (state.record.recordingState == AudioRecord.RECORDSTATE_RECORDING) state.record.stop()
        } catch (_: Exception) {
            // already stopped/released
        }
        val listener = state.routingListener
        if (listener != null) {
            try {
                state.record.removeOnRoutingChangedListener(listener)
            } catch (_: Exception) {
                // ignore
            }
        }
        try {
            state.aec?.release()
        } catch (_: Exception) {
            // ignore
        }
        try {
            state.record.release()
        } catch (_: Exception) {
            // ignore
        }
        if (recordState === state) recordState = null
    }

    // ---- read loop ---------------------------------------------------------------------------

    private fun readLoop(initial: RecordState) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val policy = ReadErrorPolicy()
        var state = initial
        var resampler: StreamingResampler? = null
        var shortBuffer = ShortArray(0)
        var outBuffer = ShortArray(0)
        var readSamples = 0
        var lastLoopStartAtMs = -1L
        var lastStateCheckAtMs = clock()
        var lastOverrunSampleAtMs = clock()
        var lastFrameEmittedAtMs = -1L
        var pendingInternalRebuild: PendingInternalRebuild? = null
        var exitingReason: String? = null
        val scoProbe = ScoBandwidthProbe()
        var lastScoVerdict = -1

        fun configureBuffers(st: RecordState) {
            resampler = if (st.actualRate == Protocol.UPLINK_SAMPLE_RATE) {
                null
            } else {
                StreamingResampler(st.actualRate, Protocol.UPLINK_SAMPLE_RATE)
            }
            readSamples = maxOf(320, st.actualRate / 50) // ~20 ms per blocking read
            shortBuffer = ShortArray(readSamples)
            outBuffer = ShortArray(maxOf(512, (readSamples.toLong() * Protocol.UPLINK_SAMPLE_RATE / st.actualRate).toInt() + 8))
            scoProbe.reset()
            lastScoVerdict = -1
        }
        configureBuffers(state)

        // Sink side of the chunker: one fresh ByteArray per frame, handed to a NON-blocking enqueue.
        val chunker = Pcm16FrameChunker(Protocol.UPLINK_FRAME_BYTES) { frame ->
            val at = clock()
            val st = state
            if (!st.firstFrameSeen) {
                st.firstFrameSeen = true
                val latency = (at - st.startedAtMs).coerceAtLeast(0L)
                producerIdentity = producerIdentity?.copy(startToFirstFrameMs = latency)
                if (producerDiagnosticsActive) diagnostics.onFirstFrameLatency(latency)
            }
            val pending = pendingInternalRebuild
            if (pending != null) {
                pendingInternalRebuild = null
                val routed = try {
                    st.record.routedDevice
                } catch (_: Exception) {
                    null
                }
                // L6: rebuild records belong to the ACTIVE producer; a candidate that has not
                // been activated must not add its in-thread rebuild to the shared snapshot.
                if (producerDiagnosticsActive) diagnostics.addRebuild(
                    CaptureRebuildRecord(
                        t = at,
                        reason = pending.reason,
                        prevDevice = targetLabel(),
                        nextDevice = targetLabel(),
                        prevRoute = pending.prevRoute,
                        nextRoute = "source=${st.source},rate=${st.actualRate}",
                        stopOldDurationMs = pending.stopDurationMs,
                        startNewDurationMs = pending.startDurationMs,
                        timeToFirstFrameMs = at - pending.startAtMs,
                        gapMs = if (pending.lastFrameAtMs >= 0) at - pending.lastFrameAtMs else -1L,
                        attemptStartAtMs = pending.startAtMs,
                        recoveredAtMs = at,
                        nextSource = st.source,
                        nextRate = st.actualRate,
                        routedDeviceType = routed?.type ?: -1,
                        routedDeviceId = routed?.id ?: -1,
                    ),
                )
            }
            lastFrameEmittedAtMs = at
            sink(frame)
        }

        fun appendSamples(buf: ShortArray, n: Int) {
            val r = resampler
            if (r == null) {
                chunker.append(buf, n)
            } else {
                val outN = r.process(buf, n, outBuffer)
                if (outN > 0) chunker.append(outBuffer, outN)
            }
        }

        /**
         * SCO bandwidth estimate from the captured 16 kHz PCM. Only a record actually routed
         * to a Bluetooth SCO input at the 16 kHz client rate is analysed; the framework
         * resamples an 8 kHz narrowband SCO link to the requested 16 kHz as well, so the
         * spectrum (energy above 4 kHz), not getSampleRate(), is the evidence.
         */
        fun probeScoBandwidth(st: RecordState, rec: AudioRecord, buf: ShortArray, n: Int) {
            if (!preferCommunicationSource) return
            if (st.actualRate != Protocol.UPLINK_SAMPLE_RATE) return
            val routedType = try {
                rec.routedDevice?.type ?: -1
            } catch (_: Exception) {
                -1
            }
            if (routedType != MicDeviceTypes.BLUETOOTH_SCO) return
            val verdict = scoProbe.feed(buf, n).wire
            if (verdict != lastScoVerdict) {
                lastScoVerdict = verdict
                if (producerDiagnosticsActive) diagnostics.onScoBandwidth(verdict)
            }
        }

        fun sampleOverrun(rec: AudioRecord) {
            try {
                val value = readOverrunCount(rec)
                if (producerDiagnosticsActive) {
                    if (value >= 0) diagnostics.onOverrunSample(value.toLong())
                    else diagnostics.onOverrunUnavailable()
                }
            } catch (_: Exception) {
                // diagnostics only
            }
        }

        // In-thread AudioRecord rebuild after a read error / stall / lost recording state.
        // The timeline lives in the pure-Kotlin InternalCaptureRebuilder (H4, JVM-tested with an
        // injected clock): make-before-break tries a few configs immediately while the old record
        // is still alive (no sleeps between them); only when the platform refuses a second
        // concurrent record is the dead old one released and the replacement retried with a
        // compressed backoff (10/20 ms, 3 attempts total in the fallback path). The whole hole
        // is recorded through PendingInternalRebuild when the replacement produces its first
        // frame (gap from the last delivered frame), or as an unresolved lower-bound gap at stop.
        val rebuilder = InternalCaptureRebuilder<RecordState>(
            clock = clock,
            sleep = { ms -> sleepQuietly(ms) },
            running = { running },
        )

        fun tryCandidate(index: Int): RecordState? = try {
            tryStartConfig(index)
        } catch (e: AudioCaptureException) {
            diagnostics.setLastError(e.message)
            null
        } catch (_: Exception) {
            null
        }

        fun rebuildRecord(advanceParams: Boolean, delayMs: Long, reason: String): Boolean {
            val old = state
            if (!running) return false
            // Caller-supplied delay (from ReadErrorPolicy) is already 0 for dead/invalid
            // objects; keep any remaining wait short so we never sleep through a VAD window.
            if (delayMs > 0 && !sleepQuietly(delayMs.coerceAtMost(ReadErrorPolicy.MAX_SAME_RECORD_RETRY_MS))) return false
            val firstIndex = if (advanceParams) (old.configIndex + 1) % configs.size else old.configIndex
            val result = rebuilder.rebuild(
                firstIndex = firstIndex,
                configCount = configs.size,
                tryStart = { idx -> tryCandidate(idx) },
                onCandidateRunning = { candidate -> recordState = candidate },
                releaseOld = {
                    try {
                        val ov = readOverrunCount(old.record)
                        if (producerDiagnosticsActive) {
                            if (ov >= 0) diagnostics.onRecordStopped(ov.toLong())
                        }
                    } catch (_: Exception) {
                        // ignore
                    }
                    releaseState(old)
                },
            ) ?: return false
            val newState = result.newState
            if (!running && !result.oldReleasedBeforeCandidate) {
                // Phase-1 candidate started while stop() was requested: release it directly
                // (phase-2 candidates are installed and drained/flushed by the stop path below).
                releaseState(newState)
                return false
            }
            state = newState
            recordState = newState
            configureBuffers(newState)
            policy.onRecordRebuilt()
            pendingInternalRebuild = PendingInternalRebuild(
                reason = reason,
                prevRoute = "source=${old.source},rate=${old.actualRate}",
                stopDurationMs = result.stopDurationMs,
                startDurationMs = result.startDurationMs,
                startAtMs = result.candidateStartAtMs,
                lastFrameAtMs = lastFrameEmittedAtMs,
            )
            lastLoopStartAtMs = -1L
            lastStateCheckAtMs = clock()
            lastOverrunSampleAtMs = clock()
            return true
        }

        loop@ while (running) {
            val st = state
            val rec = st.record
            val loopStart = clock()
            var threw = false
            val n: Int = try {
                rec.read(shortBuffer, 0, readSamples)
            } catch (_: Exception) {
                threw = true
                ReadErrorKind.OTHER.code
            }
            val dt = if (lastLoopStartAtMs >= 0) (loopStart - lastLoopStartAtMs).coerceAtLeast(0L) else -1L
            lastLoopStartAtMs = loopStart
            // Sample the mute gate right after a successful read. This is diagnostics only; the
            // read loop deliberately does not branch on mute (capture never stops for mute).
            val muteProbe = if (!threw && n > 0) isUplinkMuted() else null
            // L6: read/overrun counters describe the active producer only; the overlapping
            // candidate's read thread no longer adds to them while it is not the producer.
            if (producerDiagnosticsActive) {
                diagnostics.onRead(dt, if (threw) ReadErrorKind.OTHER.code else n, muteProbe)
            }

            if (n > 0) {
                policy.onSuccess()
                appendSamples(shortBuffer, n)
                probeScoBandwidth(st, rec, shortBuffer, n)
            } else if (!running) {
                // Stop requested while this read was in flight: exit to drain/flush.
                break@loop
            } else if (n == 0) {
                // No data yet: never busy-spin; count and back off briefly.
                if (policy.onZeroRead()) {
                    if (policy.zeroStallBudgetExhausted()) {
                        exitingReason = "read-zero-stall"
                        break@loop
                    }
                    policy.onZeroStallRebuild()
                    if (!rebuildRecord(advanceParams = false, delayMs = 0L, reason = "read-zero-stall")) {
                        exitingReason = "record-rebuild-failed(read-zero-stall)"
                        break@loop
                    }
                    continue@loop
                }
                if (!sleepQuietly(policy.zeroSleepMs)) break@loop
            } else {
                val decision = policy.onReadError(
                    errorCode = if (threw) ReadErrorKind.OTHER.code else n,
                    hasNextParams = configs.size > 1,
                )
                when (decision) {
                    is ReadFailureDecision.RetrySameRecord -> {
                        if (!sleepQuietly(decision.delayMs)) break@loop
                    }
                    is ReadFailureDecision.RebuildRecord -> {
                        if (!rebuildRecord(decision.advanceParams, decision.delayMs, decision.reason)) {
                            exitingReason = "record-rebuild-failed(${decision.reason})"
                            break@loop
                        }
                        continue@loop
                    }
                    is ReadFailureDecision.GiveUp -> {
                        exitingReason = decision.reason
                        break@loop
                    }
                }
            }

            // Periodic health checks (not on every iteration).
            val now = clock()
            if (now - lastStateCheckAtMs >= STATE_CHECK_INTERVAL_MS) {
                lastStateCheckAtMs = now
                val recState = try {
                    rec.recordingState
                } catch (_: Exception) {
                    AudioRecord.RECORDSTATE_STOPPED
                }
                if (recState != AudioRecord.RECORDSTATE_RECORDING) {
                    if (!rebuildRecord(advanceParams = false, delayMs = 0L, reason = "recording-state-lost")) {
                        exitingReason = "record-rebuild-failed(recording-state-lost)"
                        break@loop
                    }
                    continue@loop
                }
            }
            if (now - lastOverrunSampleAtMs >= OVERRUN_SAMPLE_INTERVAL_MS) {
                lastOverrunSampleAtMs = now
                sampleOverrun(rec)
            }
        }

        // ---- stop path: drain unread buffered audio, flush the chunker tail, release -----------
        try {
            val st = state
            // Read what is still sitting in the AudioRecord ring buffer without blocking, so the
            // tail of the old microphone is not discarded at a make-before-break stop.
            val drainChunk = maxOf(512, st.actualRate / 50)
            var rounds = 0
            while (rounds++ < MAX_DRAIN_ROUNDS) {
                val buf = ShortArray(drainChunk)
                val n = try {
                    st.record.read(buf, 0, buf.size, AudioRecord.READ_NON_BLOCKING)
                } catch (_: Exception) {
                    -1
                }
                if (n <= 0) break
                val r = resampler
                if (r == null) {
                    chunker.append(buf, n)
                } else {
                    val out = ShortArray((n.toLong() * Protocol.UPLINK_SAMPLE_RATE / st.actualRate).toInt() + 8)
                    val outN = r.process(buf, n, out)
                    if (outN > 0) chunker.append(out, outN)
                }
            }
            val flush = chunker.flush()
            if (producerDiagnosticsActive) {
                if (flush.flushedBytes > 0) diagnostics.onTailFlushed(flush.flushedBytes.toLong())
                if (flush.discardedBytes > 0) diagnostics.onChunkerDiscarded(flush.discardedBytes.toLong())
            }
            val pending = pendingInternalRebuild
            if (pending != null) {
                pendingInternalRebuild = null
                val nowAtStop = clock()
                val routedAtStop = try {
                    st.record.routedDevice
                } catch (_: Exception) {
                    null
                }
                if (producerDiagnosticsActive) diagnostics.addRebuild(
                    CaptureRebuildRecord(
                        t = nowAtStop,
                        reason = pending.reason,
                        prevDevice = targetLabel(),
                        nextDevice = targetLabel(),
                        prevRoute = pending.prevRoute,
                        nextRoute = "source=${st.source},rate=${st.actualRate}",
                        stopOldDurationMs = pending.stopDurationMs,
                        startNewDurationMs = pending.startDurationMs,
                        timeToFirstFrameMs = -1L,
                        // The replacement never produced a frame: report the lower-bound hole
                        // from the last delivered frame until teardown.
                        gapMs = if (pending.lastFrameAtMs >= 0) (nowAtStop - pending.lastFrameAtMs).coerceAtLeast(0L) else -1L,
                        attemptStartAtMs = pending.startAtMs,
                        recoveredAtMs = -1L,
                        nextSource = st.source,
                        nextRate = st.actualRate,
                        routedDeviceType = routedAtStop?.type ?: -1,
                        routedDeviceId = routedAtStop?.id ?: -1,
                    ),
                )
            }
            try {
                val ov = readOverrunCount(st.record)
                if (producerDiagnosticsActive) {
                    if (ov >= 0) diagnostics.onRecordStopped(ov.toLong())
                    else diagnostics.onOverrunUnavailable()
                }
            } catch (_: Exception) {
                // ignore
            }
        } catch (_: Exception) {
            // The stop path must always release the record below.
        } finally {
            releaseState(state)
        }

        val reason = exitingReason
        if (reason != null && running) {
            running = false
            try {
                onUnrecoverable(reason)
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun sleepQuietly(ms: Long): Boolean {
        if (ms <= 0) return true
        return try {
            Thread.sleep(ms)
            true
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    private companion object {
        val hiddenOverrunMethod: java.lang.reflect.Method? by lazy {
            try {
                AudioRecord::class.java.getMethod("getOverrunCount")
            } catch (_: Throwable) {
                null
            }
        }
        const val STOP_JOIN_TIMEOUT_MS = 1500L
        const val STOP_FORCE_JOIN_TIMEOUT_MS = 500L
        const val STATE_CHECK_INTERVAL_MS = 500L
        const val OVERRUN_SAMPLE_INTERVAL_MS = 250L
        const val MAX_DRAIN_ROUNDS = 32
    }
}

/** Cleanup hooks used when a just-started AEC candidate is rejected (fake-able in JVM tests). */
internal interface AecCandidateCleanup {
    fun stopRecord()
    fun releaseEffect()
    fun releaseRecord()
}

/**
 * Post-start AEC verification gate (M1).
 *
 * The explicit AcousticEchoCanceler is enabled and verified before startRecording(), but
 * some HALs reset it when the stream starts (captured as `enabledAfterStart=false`). A
 * non-VOICE_COMMUNICATION candidate on a route that requires echo cancellation must not
 * stay active unverified while a later VOICE_COMMUNICATION candidate is still available:
 * this gate stops/releases the record and effect (through [AecCandidateCleanup]) and tells
 * the caller to retry the next candidate. When no VOICE_COMMUNICATION fallback remains the
 * candidate is kept (a working microphone without verified AEC is better than no capture);
 * diagnostics record `aecEnabled=false` for that active source.
 */
internal object AecStartGate {
    fun shouldRejectAfterStart(
        echoCancellationRequired: Boolean,
        source: Int,
        available: Boolean,
        requested: Boolean,
        enabledAfterStart: Boolean,
        communicationFallbackRemains: Boolean,
        cleanup: AecCandidateCleanup,
    ): Boolean {
        val verified = AecPolicy.isExplicitlyVerified(available, requested, enabledAfterStart)
        val reject = AecPolicy.shouldFallbackToCommunicationSource(
            echoCancellationRequired = echoCancellationRequired,
            source = source,
            explicitAecVerified = verified,
            communicationFallbackRemains = communicationFallbackRemains,
        )
        if (!reject) return false
        // Release order matches the normal failure path: stop the stream, drop the effect
        // bound to its session, then release the record.
        try {
            cleanup.stopRecord()
        } catch (_: Exception) {
            // ignore: cleanup must continue
        }
        try {
            cleanup.releaseEffect()
        } catch (_: Exception) {
            // ignore
        }
        try {
            cleanup.releaseRecord()
        } catch (_: Exception) {
            // ignore
        }
        return true
    }
}

/** Accumulates 16 kHz mono PCM16 samples and emits fixed-size little-endian byte frames. */
internal class Pcm16FrameChunker(
    private val frameBytes: Int,
    private val onFrame: (ByteArray) -> Unit,
) {
    private var pending = ByteArray(frameBytes * 2)
    private var count = 0

    class FlushResult(val flushedBytes: Int, val discardedBytes: Int)

    val pendingByteCount: Int get() = count

    fun append(samples: ShortArray, length: Int = samples.size) {
        val n = length.coerceAtMost(samples.size)
        if (n <= 0) return
        val byteCount = n * 2
        if (count + byteCount > pending.size) {
            pending = pending.copyOf(maxOf(pending.size * 2, count + byteCount))
        }
        var offset = count
        for (i in 0 until n) {
            val s = samples[i].toInt()
            pending[offset++] = (s and 0xFF).toByte()
            pending[offset++] = ((s shr 8) and 0xFF).toByte()
        }
        count += byteCount
        while (count >= frameBytes) {
            emit(frameBytes)
        }
    }

    private fun emit(size: Int) {
        // Fresh array per frame: the sink may retain it after this call returns.
        val frame = pending.copyOfRange(0, size)
        onFrame(frame)
        val rest = count - size
        if (rest > 0) System.arraycopy(pending, size, pending, 0, rest)
        count = rest
    }

    /**
     * Emits the remaining even-length tail as ONE short frame (<= frameBytes) and clears the
     * buffer. The protocol accepts a final short even frame; nothing is padded with zeros.
     */
    fun flush(): FlushResult {
        var discarded = 0
        if (count % 2 != 0) {
            count -= 1
            discarded = 1
        }
        val flushed = count
        if (flushed > 0) emit(flushed) else count = 0
        return FlushResult(flushed, discarded)
    }
}

/**
 * Streaming resampler to 16 kHz.
 *  - Integer downsampling ratios (48k→16k = 3, 32k→16k = 2) use a box average over the
 *    factor's input samples, which also acts as a crude anti-alias filter.
 *  - Everything else (44.1k→16k, 24k→16k, 8k→16k) uses linear interpolation on a global
 *    fractional source position; state carries across read buffers so there are no clicks
 *    at buffer boundaries.
 *
 * [process] with an output buffer writes into the caller's reusable array (zero allocation in
 * the capture hot path); the allocating overload is kept for tests / non-critical callers.
 */
internal class StreamingResampler(
    private val inputRate: Int,
    private val outputRate: Int,
) {
    private val step: Double = inputRate.toDouble() / outputRate.toDouble()
    private val integerFactor: Int? =
        if (inputRate > outputRate && inputRate % outputRate == 0) inputRate / outputRate else null

    // Integer-decimation state.
    private val carry = ShortArray(integerFactor ?: 0)
    private var carryCount = 0

    // Linear-interpolation state.
    private var nextSrcPos = 0.0
    private var baseIndex = 0L
    private var prevLast = 0.toShort()

    /** Required output capacity for [process] when feeding [count] input samples. */
    fun outputCapacity(count: Int): Int {
        val factor = integerFactor
        return if (factor != null) (carryCount + count) / factor + 1 else (count / step).toInt() + 4
    }

    fun process(input: ShortArray, count: Int): ShortArray {
        if (count <= 0) return ShortArray(0)
        val out = ShortArray(outputCapacity(count))
        val outCount = process(input, count, out)
        return if (outCount == out.size) out else out.copyOf(outCount)
    }

    /** Writes up to out.size output samples; returns the number written. */
    fun process(input: ShortArray, count: Int, out: ShortArray): Int {
        if (count <= 0) return 0
        val factor = integerFactor
        return if (factor != null) processAverage(input, count, factor, out) else processLinear(input, count, out)
    }

    private fun processAverage(input: ShortArray, count: Int, factor: Int, out: ShortArray): Int {
        var outCount = 0
        var index = 0
        while (outCount < out.size) {
            while (carryCount < factor && index < count) {
                carry[carryCount++] = input[index++]
            }
            if (carryCount < factor) break
            var sum = 0
            for (i in 0 until factor) sum += carry[i].toInt()
            out[outCount++] = (sum / factor).toShort()
            carryCount = 0
        }
        return outCount
    }

    private fun processLinear(input: ShortArray, count: Int, out: ShortArray): Int {
        var outCount = 0
        val lastGlobal = baseIndex + count - 1
        while (outCount < out.size) {
            val g = nextSrcPos.toLong()
            if (g > lastGlobal) break
            val frac = nextSrcPos - g.toDouble()
            val s0: Int = if (g < baseIndex) {
                if (g == baseIndex - 1) prevLast.toInt() else break
            } else {
                input[(g - baseIndex).toInt()].toInt()
            }
            val value: Double = if (frac == 0.0) {
                s0.toDouble()
            } else {
                if (g + 1 > lastGlobal) break
                val s1: Int = if (g + 1 < baseIndex) {
                    prevLast.toInt()
                } else {
                    input[(g + 1 - baseIndex).toInt()].toInt()
                }
                s0 + (s1 - s0) * frac
            }
            out[outCount++] = value.roundToInt().coerceIn(-32768, 32767).toShort()
            nextSrcPos += step
        }
        prevLast = input[count - 1]
        baseIndex += count
        return outCount
    }
}
