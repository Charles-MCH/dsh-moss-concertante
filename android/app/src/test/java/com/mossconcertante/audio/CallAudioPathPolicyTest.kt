package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for the AEC / audio-path decisions that used to be implicit in the Android
 * framework calls: capture source order, explicit-AEC verification fallback, communication
 * mode / speakerphone selection for the current input route, rebuild-reason summaries and the
 * new AEC diagnostics on the recorder.
 */
class CallAudioPathPolicyTest {

    // ---- capture source order & plan ---------------------------------------------------------

    @Test
    fun bluetoothScoStillTriesVoiceCommunicationFirst() {
        assertEquals(
            listOf(
                CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                CallAudioPathPolicy.SOURCE_MIC,
            ),
            CaptureConfigPlanner.sourceOrder(preferCommunicationSource = true, aecRequired = true).toList(),
        )
        val plan = CaptureConfigPlanner.plan(preferCommunicationSource = true, aecRequired = true)
        assertEquals(18, plan.size)
        assertEquals(CaptureRecordConfig(16000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION), plan.first())
    }

    @Test
    fun headsetRouteKeepsVoiceRecognitionFirstForAsrFriendliness() {
        assertEquals(
            listOf(
                CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.SOURCE_MIC,
            ),
            CaptureConfigPlanner.sourceOrder(preferCommunicationSource = false, aecRequired = false).toList(),
        )
        val plan = CaptureConfigPlanner.plan(preferCommunicationSource = false, aecRequired = false)
        assertEquals(CaptureRecordConfig(16000, CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION), plan.first())
        // 16 kHz first, then the device rates that are resampled in software.
        assertEquals(listOf(16000, 48000, 44100, 32000, 24000, 8000), CaptureConfigPlanner.SAMPLE_RATES.toList())
        // Same source set regardless of preference.
        assertEquals(
            CaptureConfigPlanner.sourceOrder(true, true).toSet(),
            CaptureConfigPlanner.sourceOrder(false, false).toSet(),
        )
    }

    @Test
    fun builtInFullDuplexRouteUsesVoiceCommunicationFirstForPlatformAec() {
        // Android CDD 5.4.4 only asks vendors to insert AEC for VOICE_COMMUNICATION capture; a
        // built-in speaker route therefore tries VOICE_COMMUNICATION before VOICE_RECOGNITION.
        assertEquals(
            listOf(
                CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                CallAudioPathPolicy.SOURCE_MIC,
            ),
            CaptureConfigPlanner.sourceOrder(preferCommunicationSource = false, aecRequired = true).toList(),
        )
        val plan = CaptureConfigPlanner.plan(preferCommunicationSource = false, aecRequired = true)
        assertEquals(CaptureRecordConfig(16000, CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION), plan.first())
        // Same candidate list as Bluetooth SCO, so a fallback from 16k VC still has 48k VC.
        assertEquals(plan, CaptureConfigPlanner.plan(preferCommunicationSource = true, aecRequired = true))
        assertEquals(18, plan.size)
        assertTrue(plan.contains(CaptureRecordConfig(16000, CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION)))
    }

    @Test
    fun communicationFallbackLookupFindsALaterVoiceCommunicationCandidate() {
        val vrFirst = CaptureConfigPlanner.plan(preferCommunicationSource = false, aecRequired = false)
        // Index 0 is 16k VOICE_RECOGNITION: the very next candidate is 16k VOICE_COMMUNICATION.
        assertTrue(CaptureConfigPlanner.hasCommunicationSourceAfter(vrFirst, 0))
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, vrFirst[1].source)
        // Tried as MIC at 16k (index 2) there are still 48k VOICE_COMMUNICATION candidates.
        assertTrue(CaptureConfigPlanner.hasCommunicationSourceAfter(vrFirst, 2))
        // The last candidate (8k MIC) has nothing after it.
        assertFalse(CaptureConfigPlanner.hasCommunicationSourceAfter(vrFirst, vrFirst.lastIndex))
        // Communication-first plan: 16k VOICE_COMMUNICATION itself is index 0; later rates remain.
        val vcFirst = CaptureConfigPlanner.plan(preferCommunicationSource = true, aecRequired = true)
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, vcFirst[0].source)
        // In the VC-first plan a fallback VOICE_RECOGNITION candidate (index 1) still has VC
        // candidates at later rates to fall back to.
        assertEquals(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, vcFirst[1].source)
        assertTrue(CaptureConfigPlanner.hasCommunicationSourceAfter(vcFirst, 1))
        assertFalse(CaptureConfigPlanner.hasCommunicationSourceAfter(vcFirst, vcFirst.lastIndex))
    }

    // ---- route classification ----------------------------------------------------------------

    @Test
    fun bluetoothRoutesNeedCommunicationSourceAndEchoCancellation() {
        assertTrue(CallAudioPathPolicy.preferCommunicationSource(bluetoothRoute = true, bluetoothPending = false))
        assertTrue(CallAudioPathPolicy.preferCommunicationSource(bluetoothRoute = false, bluetoothPending = true))
        assertFalse(CallAudioPathPolicy.preferCommunicationSource(bluetoothRoute = false, bluetoothPending = false))

        for ((route, pending) in listOf(true to false, false to true)) {
            assertTrue(
                "Bluetooth route/pending requires AEC",
                CallAudioPathPolicy.echoCancellationRequired(
                    kind = MicKind.BLUETOOTH_SCO,
                    deviceType = MicDeviceTypes.BLUETOOTH_SCO,
                    bluetoothRoute = route,
                    bluetoothPending = pending,
                ),
            )
        }
        assertTrue(
            CallAudioPathPolicy.echoCancellationRequired(
                kind = MicKind.BLUETOOTH_SCO,
                deviceType = MicDeviceTypes.BLUETOOTH_SCO,
                bluetoothRoute = true,
                bluetoothPending = false,
            ),
        )
    }

    @Test
    fun builtInAndSystemDefaultNeedEchoCancellationAndLoudspeaker() {
        for (kind in listOf<MicKind?>(MicKind.BUILTIN, null, MicKind.OTHER)) {
            assertTrue("$kind must require AEC", CallAudioPathPolicy.echoCancellationRequired(kind, 0, false, false))
            assertTrue("$kind must use the loudspeaker", CallAudioPathPolicy.speakerphoneOn(kind, 0, false, false))
            assertFalse(CallAudioPathPolicy.preferCommunicationSource(false, false))
        }
        // Explicit built-in mic device type.
        assertTrue(
            CallAudioPathPolicy.echoCancellationRequired(
                MicKind.BUILTIN, MicDeviceTypes.BUILTIN_MIC, false, false,
            ),
        )
    }

    @Test
    fun wiredAndUsbHeadsetsStayRecognitionFirstAndDoNotUseLoudspeaker() {
        for ((kind, type) in listOf(
            MicKind.WIRED_HEADSET to MicDeviceTypes.WIRED_HEADSET,
            MicKind.USB to MicDeviceTypes.USB_HEADSET,
        )) {
            assertTrue(CallAudioPathPolicy.isHeadsetRoute(kind, type))
            assertFalse("$kind is not an echo route", CallAudioPathPolicy.echoCancellationRequired(kind, type, false, false))
            assertFalse("$kind must play through the headset", CallAudioPathPolicy.speakerphoneOn(kind, type, false, false))
            assertFalse(CallAudioPathPolicy.preferCommunicationSource(false, false))
        }
    }

    @Test
    fun bareUsbMicrophoneKeepsLoudspeakerAndNeedsEchoCancellation() {
        for (type in listOf(MicDeviceTypes.USB_DEVICE, MicDeviceTypes.USB_ACCESSORY)) {
            assertFalse(CallAudioPathPolicy.isHeadsetRoute(MicKind.USB, type))
            assertTrue(CallAudioPathPolicy.echoCancellationRequired(MicKind.USB, type, false, false))
            assertTrue(CallAudioPathPolicy.speakerphoneOn(MicKind.USB, type, false, false))
        }
    }

    @Test
    fun bluetoothReadyAndPendingNeverRequestTheLoudspeaker() {
        assertFalse(
            CallAudioPathPolicy.speakerphoneOn(
                MicKind.BLUETOOTH_SCO, MicDeviceTypes.BLUETOOTH_SCO, bluetoothRoute = true, bluetoothPending = false,
            ),
        )
        // M2/H1: a pending SCO attempt does not own the output path; the policy must not treat
        // it as a loudspeaker route (the controller preserves the current output state itself
        // and never calls this with bluetoothPending=true for a live fallback).
        assertFalse(
            CallAudioPathPolicy.speakerphoneOn(
                MicKind.BLUETOOTH_SCO, MicDeviceTypes.BLUETOOTH_SCO, bluetoothRoute = false, bluetoothPending = true,
            ),
        )
        // The real built-in fallback still asks for the loudspeaker.
        assertTrue(
            CallAudioPathPolicy.speakerphoneOn(
                MicKind.BUILTIN, MicDeviceTypes.BUILTIN_MIC, bluetoothRoute = false, bluetoothPending = false,
            ),
        )
    }

    @Test
    fun effectiveCommunicationPreferenceIgnoresTheRawFlagWhenAecAlreadyForcesIt() {
        // M3: AEC-required routes are VOICE_COMMUNICATION-first regardless of the raw flag.
        assertTrue(CaptureConfigPlanner.effectivePreferCommunicationSource(true, aecRequired = false))
        assertFalse(CaptureConfigPlanner.effectivePreferCommunicationSource(false, aecRequired = false))
        assertFalse(CaptureConfigPlanner.effectivePreferCommunicationSource(true, aecRequired = true))
        assertFalse(CaptureConfigPlanner.effectivePreferCommunicationSource(false, aecRequired = true))
        // Same plan for both raw values when AEC is required: pending vs built-in fallback.
        assertEquals(
            CaptureConfigPlanner.plan(preferCommunicationSource = true, aecRequired = true),
            CaptureConfigPlanner.plan(preferCommunicationSource = false, aecRequired = true),
        )
    }

    // ---- explicit AEC verification / fallback ------------------------------------------------

    @Test
    fun verifiedExplicitAecKeepsTheAsrFriendlySource() {
        assertTrue(AecPolicy.isExplicitlyVerified(available = true, requested = true, enabledAfterSet = true))
        assertFalse(AecPolicy.isExplicitlyVerified(true, true, false))
        assertFalse(AecPolicy.isExplicitlyVerified(false, true, true))
        assertFalse(AecPolicy.isExplicitlyVerified(true, false, true))

        // VOICE_RECOGNITION + verified explicit AEC on an echo route: keep it.
        assertFalse(
            AecPolicy.shouldFallbackToCommunicationSource(
                echoCancellationRequired = true,
                source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                explicitAecVerified = true,
                communicationFallbackRemains = true,
            ),
        )
    }

    @Test
    fun unverifiedExplicitAecOnVoiceRecognitionFallsBackToVoiceCommunication() {
        for (source in listOf(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, CallAudioPathPolicy.SOURCE_MIC)) {
            assertTrue(
                "source=$source without verified AEC must fall back",
                AecPolicy.shouldFallbackToCommunicationSource(
                    echoCancellationRequired = true,
                    source = source,
                    explicitAecVerified = false,
                    communicationFallbackRemains = true,
                ),
            )
        }
    }

    @Test
    fun fallbackIsNotAttemptedWhenNotRequiredOrAlreadyOnCommunicationSourceOrNoCandidateLeft() {
        // Headsets do not require AEC: never skip a working microphone.
        assertFalse(
            AecPolicy.shouldFallbackToCommunicationSource(
                echoCancellationRequired = false,
                source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                explicitAecVerified = false,
                communicationFallbackRemains = true,
            ),
        )
        // Already VOICE_COMMUNICATION: platform AEC is the guarantee even if the explicit
        // effect's getEnabled() failed, so the candidate is kept.
        assertFalse(
            AecPolicy.shouldFallbackToCommunicationSource(
                echoCancellationRequired = true,
                source = CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION,
                explicitAecVerified = false,
                communicationFallbackRemains = true,
            ),
        )
        // Nothing left to fall back to: a working mic without verified AEC beats no mic.
        assertFalse(
            AecPolicy.shouldFallbackToCommunicationSource(
                echoCancellationRequired = true,
                source = CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION,
                explicitAecVerified = false,
                communicationFallbackRemains = false,
            ),
        )
    }

    @Test
    fun echoCancellationEvidenceCombinesPlatformSourceAndExplicitVerification() {
        assertTrue(AecPolicy.pathHasEchoCancellationEvidence(CallAudioPathPolicy.SOURCE_VOICE_COMMUNICATION, false))
        assertTrue(AecPolicy.pathHasEchoCancellationEvidence(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, true))
        assertFalse(AecPolicy.pathHasEchoCancellationEvidence(CallAudioPathPolicy.SOURCE_VOICE_RECOGNITION, false))
        assertFalse(AecPolicy.pathHasEchoCancellationEvidence(CallAudioPathPolicy.SOURCE_MIC, false))
    }

    // ---- playback path constants ---------------------------------------------------------------

    @Test
    fun playbackAndFocusUseTheVoiceCommunicationUsage() {
        assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, CallAudioPathPolicy.PLAYBACK_USAGE)
        assertEquals(2, CallAudioPathPolicy.PLAYBACK_USAGE)
        assertEquals(CallAudioPathPolicy.CONTENT_TYPE_SPEECH, CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)
        assertEquals(1, CallAudioPathPolicy.PLAYBACK_CONTENT_TYPE)
        assertEquals(CallAudioPathPolicy.STREAM_VOICE_CALL, CallAudioPathPolicy.volumeStreamForUsage(2))
        assertEquals(CallAudioPathPolicy.STREAM_MUSIC, CallAudioPathPolicy.volumeStreamForUsage(1))
        assertEquals("VOICE_COMMUNICATION", CallAudioPathPolicy.sourceName(7))
        assertEquals("VOICE_RECOGNITION", CallAudioPathPolicy.sourceName(6))
    }

    @Test
    fun routeDependentPlaybackUsageKeepsAecOnBuiltInAndRestoresMediaOnHeadsets() {
        assertTrue(CallAudioPathPolicy.HEADSET_PLAYBACK_USES_MEDIA)
        assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, CallAudioPathPolicy.PLAYBACK_USAGE_BUILTIN)
        assertEquals(CallAudioPathPolicy.USAGE_MEDIA, CallAudioPathPolicy.PLAYBACK_USAGE_HEADSET)
        // Built-in loudspeaker / earpiece stay on the voice-communication path for platform AEC.
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BUILTIN_SPEAKER, bluetoothRoute = false, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BUILTIN_EARPIECE, bluetoothRoute = false, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BUILTIN_MIC, bluetoothRoute = false, bluetoothPending = false),
        )
        // A pending SCO attempt is still on the phone output path (not yet the headset).
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BLUETOOTH_SCO, bluetoothRoute = false, bluetoothPending = true),
        )
        // Ready Bluetooth / wired / USB / BLE headsets use media usage -> STREAM_MUSIC volume keys.
        assertEquals(
            CallAudioPathPolicy.USAGE_MEDIA,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BLUETOOTH_SCO, bluetoothRoute = true, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_MEDIA,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.WIRED_HEADSET, bluetoothRoute = false, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_MEDIA,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.USB_HEADSET, bluetoothRoute = false, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_MEDIA,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.BLE_HEADSET, bluetoothRoute = true, bluetoothPending = false),
        )
        // A bare USB mic is not a headset: loudspeaker playback keeps voice communication.
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.USB_DEVICE, bluetoothRoute = false, bluetoothPending = false),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(MicDeviceTypes.UNKNOWN, bluetoothRoute = false, bluetoothPending = false),
        )
        // The controlling stream follows the usage.
        assertEquals(CallAudioPathPolicy.STREAM_MUSIC, CallAudioPathPolicy.volumeStreamForUsage(CallAudioPathPolicy.USAGE_MEDIA))
        assertEquals(
            CallAudioPathPolicy.STREAM_VOICE_CALL,
            CallAudioPathPolicy.volumeStreamForUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION),
        )
        assertEquals(CallAudioPathPolicy.STREAM_BLUETOOTH_SCO, 6)
    }

    @Test
    fun headsetUsageExperimentVariantBUsesVoiceCommunicationAndVoiceCallVolume() {
        // Default remains variant A (USAGE_MEDIA) for a ready Bluetooth headset.
        val bt = MicRouteUpdate(
            revision = 1L,
            restartRevision = 1L,
            selectionKey = MicSelectionCodec.AUTO,
            deviceKey = "bt",
            deviceName = "headset",
            deviceType = MicDeviceTypes.BLUETOOTH_SCO,
            devices = emptyList(),
            forced = true,
            preferredDevice = null,
            routeLabel = "",
            notice = null,
            bluetoothRoute = true,
            bluetoothPending = false,
            scoReady = true,
        )
        assertEquals(CallAudioPathPolicy.USAGE_MEDIA, CallAudioPathPolicy.playbackUsageForUpdate(bt))
        // Switch ON (variant B): headset routes use USAGE_VOICE_COMMUNICATION.
        val usageB = CallAudioPathPolicy.playbackUsageForUpdate(bt, headsetUsesMedia = false)
        assertEquals(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, usageB)
        for (type in listOf(
            MicDeviceTypes.BLUETOOTH_SCO,
            MicDeviceTypes.BLE_HEADSET,
            MicDeviceTypes.WIRED_HEADSET,
            MicDeviceTypes.USB_HEADSET,
        )) {
            assertEquals(
                "variant B headset type=$type",
                CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
                CallAudioPathPolicy.playbackUsageForRoute(
                    deviceType = type,
                    bluetoothRoute = type == MicDeviceTypes.BLUETOOTH_SCO || type == MicDeviceTypes.BLE_HEADSET,
                    bluetoothPending = false,
                    headsetUsesMedia = false,
                ),
            )
        }
        // Built-in and pending Bluetooth stay on the voice path regardless of the switch.
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(
                MicDeviceTypes.BUILTIN_SPEAKER, bluetoothRoute = false, bluetoothPending = false, headsetUsesMedia = false,
            ),
        )
        assertEquals(
            CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION,
            CallAudioPathPolicy.playbackUsageForRoute(
                MicDeviceTypes.BLUETOOTH_SCO, bluetoothRoute = false, bluetoothPending = true, headsetUsesMedia = true,
            ),
        )

        // App-side gain is a CONSTANT per usage for EVERY stream index: it never follows the
        // media, voice-call or Bluetooth SCO volume index (the platform owns the volume keys).
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 4, voiceCallVolumeMax = 6,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        val usageA = CallAudioPathPolicy.playbackUsageForUpdate(bt)
        assertEquals(CallAudioPathPolicy.STREAM_MUSIC, CallAudioPathPolicy.volumeStreamForUsage(usageA))
        assertEquals(9, CallAudioPathPolicy.volumeIndexForUsage(volumes, usageA))
        assertEquals(15, CallAudioPathPolicy.volumeMaxForUsage(volumes, usageA))
        assertEquals(1.0f, CallAudioPathPolicy.playbackGainForUsage(usageA, 9, 15), 1e-6f)
        assertEquals(1.0f, CallAudioPathPolicy.playbackGainForUsage(usageA, 0, 15), 1e-6f)
        assertEquals(1.0f, CallAudioPathPolicy.playbackGainForUsage(usageA, 1, 15), 1e-6f)

        assertEquals(CallAudioPathPolicy.STREAM_VOICE_CALL, CallAudioPathPolicy.volumeStreamForUsage(usageB))
        assertEquals(4, CallAudioPathPolicy.volumeIndexForUsage(volumes, usageB))
        assertEquals(6, CallAudioPathPolicy.volumeMaxForUsage(volumes, usageB))
        // Variant B: constant 0.25 regardless of the voice-call index 4/6 (platform applies
        // STREAM_VOICE_CALL on the built-in path / STREAM_BLUETOOTH_SCO on Bluetooth SCO).
        assertEquals(0.25f, CallAudioPathPolicy.playbackGainForUsage(usageB, 4, 6), 1e-6f)
        assertEquals(0.25f, CallAudioPathPolicy.maxPlaybackGainForUsage(usageB), 1e-6f)
        assertEquals(250, CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(usageB))
        // No double attenuation: not 0.25 * 4/6 = 1/6, and not the media 9/15 value.
        assertTrue(CallAudioPathPolicy.playbackGainForUsage(usageB, 4, 6) > 0.24f)
        // index == 0 must NOT be multiplied to 0 by the app: the platform mutes the stream.
        assertEquals(0.25f, CallAudioPathPolicy.playbackGainForUsage(usageB, 0, 6), 1e-6f)
        assertEquals(0.25f, CallAudioPathPolicy.playbackGainForUsage(usageB, 6, 6), 1e-6f)
        for (i in 0..6) {
            val g = CallAudioPathPolicy.playbackGainForUsage(usageB, i, 6)
            assertEquals("app-side gain must stay constant at index $i", 0.25f, g, 1e-6f)
        }
    }

    @Test
    fun applicationGainIsSingleLayerAndCappedPerRoute() {
        // Headset (USAGE_MEDIA / STREAM_MUSIC): no app attenuation, cap 1.0.
        assertEquals(1.0f, CallAudioPathPolicy.MAX_PLAYBACK_GAIN_HEADSET, 1e-6f)
        assertEquals(1000, CallAudioPathPolicy.MAX_PLAYBACK_GAIN_HEADSET_PERMILLE)
        assertEquals(
            1.0f,
            CallAudioPathPolicy.maxPlaybackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA),
            1e-6f,
        )
        assertEquals(1000, CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(CallAudioPathPolicy.USAGE_MEDIA))
        // Built-in speaker/earpiece (USAGE_VOICE_COMMUNICATION): keep the -12 dB ceiling.
        assertEquals(0.25f, CallAudioPathPolicy.MAX_PLAYBACK_GAIN_BUILTIN, 1e-6f)
        assertEquals(250, CallAudioPathPolicy.MAX_PLAYBACK_GAIN_BUILTIN_PERMILLE)
        assertEquals(
            0.25f,
            CallAudioPathPolicy.maxPlaybackGainForUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION),
            1e-6f,
        )
        assertEquals(250, CallAudioPathPolicy.maxPlaybackGainPermilleForUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION))

        // H-1 (headset double attenuation): USAGE_MEDIA app-side gain is the CONSTANT cap 1.0
        // for every media volume index, including index 0 (user muted: the platform silences
        // STREAM_MUSIC; the app must not conflate "muted" with "minimum step") and unknown
        // volume data. The value is APP-SIDE ONLY and excludes the platform media volume.
        for ((idx, max) in listOf(0 to 15, 1 to 15, 3 to 15, 9 to 15, 15 to 15, 7 to 7, -1 to -1, 0 to 0)) {
            assertEquals(
                "USAGE_MEDIA app gain is constant cap 1.0 at index/max=$idx/$max",
                1.0f,
                CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, idx, max),
                1e-6f,
            )
        }
        // Built-in / variant B voice path: CONSTANT 0.25 for every index/max including
        // index == 0, minimum, mid, max, unknown and out-of-range data. The app never
        // double-attenuates and never conflates "muted stream" with "minimum step"; the
        // platform applies the voice-call / SCO stream volume itself.
        for ((idx, max) in listOf(0 to 15, 1 to 15, 3 to 15, 6 to 15, 9 to 15, 15 to 15, 7 to 7, -1 to -1, 0 to 0, 100 to 15)) {
            assertEquals(
                "USAGE_VOICE_COMMUNICATION app gain is constant 0.25 at index/max=$idx/$max",
                0.25f,
                CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, idx, max),
                1e-6f,
            )
        }
        // USAGE_MEDIA is constant 1.0 for every index (not mapped).
        for (i in 0..15) {
            val g = CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, i, 15)
            assertEquals("USAGE_MEDIA app gain never follows the media index", 1.0f, g, 1e-6f)
        }
        // If HEADSET_PLAYBACK_USES_MEDIA is turned off, headsets play with USAGE_VOICE_COMMUNICATION
        // and automatically get the same constant built-in ceiling.
        assertEquals(
            0.25f,
            CallAudioPathPolicy.maxPlaybackGainForUsage(CallAudioPathPolicy.PLAYBACK_USAGE_BUILTIN),
            1e-6f,
        )
        val volumes = PlaybackStreamVolumes(
            voiceCallVolume = 6, voiceCallVolumeMax = 15,
            musicVolume = 9, musicVolumeMax = 15,
            scoVolume = 3, scoVolumeMax = 15,
        )
        assertEquals(6, CallAudioPathPolicy.volumeIndexForUsage(volumes, CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION))
        assertEquals(15, CallAudioPathPolicy.volumeMaxForUsage(volumes, CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION))
        assertEquals(9, CallAudioPathPolicy.volumeIndexForUsage(volumes, CallAudioPathPolicy.USAGE_MEDIA))
        assertEquals(15, CallAudioPathPolicy.volumeMaxForUsage(volumes, CallAudioPathPolicy.USAGE_MEDIA))
        assertEquals("vc=6/15 mu=9/15 sco=3/15", volumes.logText())
    }

    @Test
    fun pcmGainIsAppliedExactlyOnceAtTheConstantUsageCap() {
        // End-to-end sample level: source 1000 -> only the PCM multiply is applied, and the
        // USAGE_MEDIA app gain is the constant 1.0 (source untouched; platform media volume
        // is NOT part of the app-side gain).
        val src = pcm16(1000, -1000, 1000, -1000)
        val dest = ByteArray(src.size)
        // H-1: headset (USAGE_MEDIA) at mu=9/15 -> app-side gain 1.0 (NOT 0.6): the platform
        // applies STREAM_MUSIC once; the app must not attenuate a second time.
        PlaybackGain.applyPcm16(src, 0, src.size, CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, 9, 15), dest)
        assertArrayEquals(src, dest)
        // ... and it is the same for index 0 / minimum / unknown: still the constant 1.0.
        for ((idx, max) in listOf(0 to 15, 1 to 15, 3 to 15, -1 to -1)) {
            val copy = ByteArray(src.size)
            PlaybackGain.applyPcm16(src, 0, src.size, CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, idx, max), copy)
            assertArrayEquals("USAGE_MEDIA app gain must be 1.0 at $idx/$max", src, copy)
        }
        // Built-in / voice path: constant 0.25 for every stream index (including index 0),
        // applied exactly once by the PCM16 layer -> 1000 * 0.25 = 250. No index/max factor
        // (not 0.15 at vc=9/15, not 0.1 at 6/15, not 0 at index 0).
        for ((idx, max) in listOf(0 to 15, 6 to 15, 9 to 15, 15 to 15, -1 to -1)) {
            PlaybackGain.applyPcm16(
                src,
                0,
                src.size,
                CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_VOICE_COMMUNICATION, idx, max),
                dest,
            )
            assertEquals("voice-path app gain must be constant 0.25 at $idx/$max", listOf(250, -250, 250, -250), samplesOf(dest))
        }
        // Headset at max media volume passes the source through untouched (cap 1.0).
        val copy = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, CallAudioPathPolicy.playbackGainForUsage(CallAudioPathPolicy.USAGE_MEDIA, 15, 15), copy)
        assertArrayEquals(src, copy)
    }

    private fun pcm16(vararg samples: Int): ByteArray {
        val out = ByteArray(samples.size * 2)
        for ((i, s) in samples.withIndex()) {
            out[i * 2] = (s and 0xFF).toByte()
            out[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun samplesOf(pcm: ByteArray): List<Int> = (0 until pcm.size / 2).map { i ->
        ((pcm[i * 2].toInt() and 0xFF) or (pcm[i * 2 + 1].toInt() shl 8)).toShort().toInt()
    }

    @Test
    fun pcmGainPreservesLayoutRoundsAndNeverOverflows() {
        val src = pcm16(32767, -32768, 1000, -1000)
        val dest = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, 0.25f, dest)
        assertEquals(listOf(8192, -8192, 250, -250), samplesOf(dest))
        assertEquals("byte count / layout unchanged", src.size, dest.size)
        // Gain 1 copies bytes exactly; gain 0 yields silence; out-of-range gains are clamped.
        val copy = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, 1f, copy)
        assertArrayEquals(src, copy)
        val clampedHigh = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, 5f, clampedHigh)
        assertArrayEquals(src, clampedHigh)
        val silence = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, 0f, silence)
        assertArrayEquals(ByteArray(src.size), silence)
        val clampedLow = ByteArray(src.size)
        PlaybackGain.applyPcm16(src, 0, src.size, -1f, clampedLow)
        assertArrayEquals(ByteArray(src.size), clampedLow)
        // Offset + sub-slice.
        val sub = ByteArray(4)
        PlaybackGain.applyPcm16(src, 4, 4, 0.5f, sub)
        assertEquals(listOf(500, -500), samplesOf(sub))
        // Full-scale source at the cap can never clip or overflow.
        val full = pcm16(32767, -32768, -32768, 32767)
        val scaled = ByteArray(full.size)
        PlaybackGain.applyPcm16(full, 0, full.size, 0.25f, scaled)
        assertEquals(listOf(8192, -8192, -8192, 8192), samplesOf(scaled))
    }

    @Test
    fun pcmSignalStatsReportPeakRmsAndClippingRatio() {
        val silent = PcmSignalStats.of(pcm16(0, 0, 0, 0))
        assertEquals(0, silent.peak)
        assertEquals(0, silent.rms)
        assertEquals(0, silent.clipPermille)
        assertEquals(4, silent.frames)

        val steady = PcmSignalStats.of(pcm16(1000, -1000, 1000, -1000))
        assertEquals(1000, steady.peak)
        assertEquals(1000, steady.rms)
        assertEquals(0, steady.clipPermille)
        assertEquals(4, steady.frames)

        val clipped = PcmSignalStats.of(pcm16(32767, 32767, -32768, -32768))
        assertEquals(32768, clipped.peak)
        assertEquals(32767, clipped.rms)
        assertEquals(1000, clipped.clipPermille)

        val half = PcmSignalStats.of(pcm16(32767, 100, -32768, 100))
        assertEquals(500, half.clipPermille)
        assertEquals(0, PcmSignalStats.of(ByteArray(0)).frames)
    }

    // ---- rebuild reason summary ---------------------------------------------------------------

    private fun rebuild(reason: String, prev: String, next: String) = CaptureRebuildRecord(
        t = 1L, reason = reason, prevDevice = "内置麦克风", nextDevice = "蓝牙", prevRoute = prev,
        nextRoute = next, stopOldDurationMs = 0L, startNewDurationMs = 0L, timeToFirstFrameMs = 0L, gapMs = 0L,
    )

    @Test
    fun rebuildSummaryKeepsReasonCategoryAndSourceRateTransitionOnly() {
        assertEquals(
            "read-error src=7/16000->src=7/48000",
            RebuildReasonSummary.of(rebuild("read-error -6", "source=7,rate=16000", "source=7,rate=48000")),
        )
        assertEquals(
            "recording-state-lost src=7/16000->src=7/16000",
            RebuildReasonSummary.of(rebuild("recording-state-lost", "source=7,rate=16000", "source=7,rate=16000")),
        )
        assertEquals(
            "read-zero-stall src=6/16000->src=6/16000",
            RebuildReasonSummary.of(rebuild("read-zero-stall", "source=6,rate=16000", "source=6,rate=16000")),
        )
    }

    @Test
    fun rebuildSummaryStripsDeviceNamesAndNonAsciiReasons() {
        val summary = RebuildReasonSummary.of(rebuild("route:蓝牙耳机（我的）", "dev:7/7|commSource=true", "dev:3/15"))
        assertEquals("route src=unstarted->src=unstarted", summary)
        assertFalse(summary.contains("蓝"))
        assertTrue(summary.all { it.code in 0x20..0x7E })
        // A Chinese-only reason collapses to a placeholder rather than leaking the label.
        assertEquals("unknown src=unstarted->src=unstarted", RebuildReasonSummary.of(rebuild("重置", "", "")))
        // No rebuild yet -> empty string (gateway accepts ASCII <= 96).
        assertEquals("", RebuildReasonSummary.of(null))
        // Unresolved suffix after a space is dropped with the rest of the free-form text.
        assertEquals(
            "route src=unstarted->src=unstarted",
            RebuildReasonSummary.of(rebuild("route (unresolved)", "dev:7/7", "system-default")),
        )
    }

    @Test
    fun rebuildSummaryIsAlwaysBoundedAscii() {
        val long = "x".repeat(500)
        val summary = RebuildReasonSummary.of(rebuild(long, "source=123456789,rate=16000", "source=7,rate=16000"))
        assertTrue(summary.length <= RebuildReasonSummary.MAX_CHARS)
        assertTrue(summary.all { it.code in 0x20..0x7E })
        assertTrue(summary.startsWith("x"))
    }

    // ---- capture target identity ---------------------------------------------------------------

    @Test
    fun captureTargetIdentityIncludesTheAecRequirement() {
        val builtin = CaptureTarget()
        val aecBuiltin = CaptureTarget(aecRequired = true)
        assertNotEquals(builtin, aecBuiltin)
        assertNotEquals(builtin.identity, aecBuiltin.identity)
        assertTrue(aecBuiltin.identity.contains("aecReq=true"))
        assertTrue(aecBuiltin.identity.contains("commSource=false"))
        // Default identity text is unchanged for callers/tests that do not set it.
        assertEquals("system-default|commSource=false", builtin.identity)
        val bt = CaptureTarget(7, 7, "AA:BB", "Headset", preferCommunicationSource = true, aecRequired = true)
        // M3: with aecRequired=true the communication source is already forced, so the raw
        // flag does not change the effective identity.
        assertTrue(bt.identity.contains("commSource=false"))
        assertTrue(bt.identity.contains("aecReq=true"))
        val btHeadset = CaptureTarget(7, 7, "AA:BB", "Headset", preferCommunicationSource = true, aecRequired = false)
        assertTrue(btHeadset.identity.contains("commSource=true"))
    }

    // ---- diagnostics recorder ------------------------------------------------------------------

    @Test
    fun recorderKeepsAecAndScoFieldsAndResetsScoEstimatePerRecord() {
        val r = CaptureDiagnosticsRecorder()
        r.onRecordStarted(
            actualRate = 16000,
            source = 6,
            bufferBytes = 9600,
            preferredAccepted = false,
            routedType = 15,
            routedId = 3,
            aecAvailable = true,
            aecRequested = true,
            aecEnabled = true,
            aecSessionId = 77,
            outputSampleRate = 48000,
        )
        r.onScoBandwidth(1)
        var s = r.snapshot()
        assertEquals(6, s.source)
        assertEquals(15, s.routedDeviceType)
        assertTrue(s.aecAvailable)
        assertTrue(s.aecRequested)
        assertTrue(s.aecEnabled)
        assertEquals(77, s.aecSessionId)
        assertEquals(48000, s.outputSampleRate)
        assertEquals(1, s.scoBandwidth)

        // Invalid probe values are ignored.
        r.onScoBandwidth(9)
        assertEquals(1, r.snapshot().scoBandwidth)

        // A new record resets the SCO estimate (it belongs to the old record/route).
        r.onRecordStarted(16000, 7, 9600, false, 7, 9, true, true, false, 78, 48000)
        s = r.snapshot()
        assertEquals(7, s.source)
        assertEquals(7, s.routedDeviceType)
        assertEquals(9, s.routedDeviceId)
        assertTrue(s.aecAvailable)
        assertTrue(s.aecRequested)
        assertFalse(s.aecEnabled)
        assertEquals(78, s.aecSessionId)
        assertEquals(-1, s.scoBandwidth)
    }

    @Test
    fun oldRecorderCallSitesKeepDefaultAecFields() {
        val r = CaptureDiagnosticsRecorder()
        r.onRecordStarted(16000, 6, 9600, true, 15, 3)
        val s = r.snapshot()
        assertFalse(s.aecAvailable)
        assertFalse(s.aecRequested)
        assertFalse(s.aecEnabled)
        assertEquals(-1, s.aecSessionId)
        assertEquals(-1, s.scoBandwidth)
        assertEquals(0, s.outputSampleRate)
    }
}
