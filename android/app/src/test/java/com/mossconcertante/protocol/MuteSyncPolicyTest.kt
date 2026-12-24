package com.mossconcertante.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Per-connection mute contract (docs/client-protocol.md §4.3 `mute`, H3/M2).
 *
 *  - Mute belongs to ONE WebSocket connection. The only transport is the WS `mute` frame;
 *    the old HTTP global fallback (`POST /control/mute`) is gone.
 *  - Socket open re-asserts ONLY a locally muted `muted:true`; `muted:false` is NEVER sent
 *    on open (it is only sent by an explicit local unmute toggle).
 *  - The Host confirms/updates this connection's value through `state.muted`: while a local
 *    toggle is pending only the matching value is accepted (a stale `false` can never lift
 *    the local uplink gate); without a pending toggle the Host is authoritative; an old Host
 *    without the field keeps the local state.
 */
class MuteSyncPolicyTest {

    private fun mutedOf(frame: String): Boolean {
        val json = JSONObject(frame)
        assertEquals("mute", json.getString("type"))
        assertTrue("muted must be a JSON boolean", json.get("muted") is Boolean)
        return json.getBoolean("muted")
    }

    @Test
    fun socketOpenNeverSendsUnmutedAndOnlyReassertsMutedTrue() {
        val p = MuteSyncPolicy()
        assertFalse(p.muted)
        assertNull("fresh unmuted socket open must not send muted:false", p.onSocketOpened())

        p.onLocalChange(true)
        assertTrue(p.muted)
        assertEquals(true, p.pending)
        val frame = p.onSocketOpened()
        assertNotNull(frame)
        assertTrue(mutedOf(frame!!))
        assertEquals(true, p.pending)

        // After an explicit local unmute the next open sends nothing at all (never false).
        p.onLocalChange(false)
        assertFalse(p.muted)
        assertEquals(false, p.pending)
        assertNull(p.onSocketOpened())
        assertNull(p.pending)
    }

    @Test
    fun reconnectResendsMutedTrueButNeverMutedFalse() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        repeat(3) {
            p.onSocketClosed()
            assertEquals(true, mutedOf(p.onSocketOpened()!!))
            assertEquals(true, p.pending)
        }
        // Unmute while disconnected: no pending frame is sent on the new connection.
        p.onSocketClosed()
        p.onLocalChange(false)
        assertNull(p.onSocketOpened())
        assertEquals(false, p.muted)
        // Explicit mute again is re-asserted.
        p.onLocalChange(true)
        assertTrue(mutedOf(p.onSocketOpened()!!))
        // The direct local toggle is the only path that would ever emit false.
        assertFalse(mutedOf(Wire.encodeMute(false)))
    }

    @Test
    fun newSessionStartsUnmutedAndSendsNothingOnFirstOpen() {
        val first = MuteSyncPolicy()
        first.onLocalChange(true)
        assertTrue(mutedOf(first.onSocketOpened()!!))

        val second = MuteSyncPolicy()
        assertFalse(second.muted)
        assertNull(second.onSocketOpened())

        first.onNewSession()
        assertFalse(first.muted)
        assertNull(first.pending)
        assertNull(first.onSocketOpened())
    }

    @Test
    fun socketLossClearsPendingButKeepsLocalMuteForTheNextOpen() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        p.onSocketClosed()
        assertTrue("local gate must stay muted after transport loss", p.muted)
        assertNull(p.pending)
        // Reconnect: muted:true is re-asserted and awaits confirmation.
        assertTrue(mutedOf(p.onSocketOpened()!!))
        assertEquals(true, p.pending)
    }

    @Test
    fun hostInitiatedMuteAndUnmuteAreAdoptedWithoutPendingToggle() {
        val p = MuteSyncPolicy()
        assertEquals(true, p.onServerReported(true))
        assertTrue(p.muted)
        assertEquals(false, p.onServerReported(false))
        assertFalse(p.muted)
        // Repeated identical state frames change nothing.
        assertNull(p.onServerReported(false))
    }

    @Test
    fun oldHostWithoutMutedFieldKeepsLocalState() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        assertNull(p.onServerReported(null))
        assertTrue(p.muted)
        assertEquals(true, p.pending)
        // Matching confirmation after the missing field is still accepted.
        assertNull(p.onServerReported(true))
        assertNull(p.pending)
        assertTrue(p.muted)
    }

    @Test
    fun pendingLocalToggleIgnoresMismatchingStaleStateAndConfirmsOnMatch() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        // A stale state from before the mute arrived: must NOT flip the user's explicit mute.
        assertNull(p.onServerReported(false))
        assertTrue(p.muted)
        assertEquals(true, p.pending)
        // The matching confirmation clears pending without changing the local value.
        assertNull(p.onServerReported(true))
        assertTrue(p.muted)
        assertNull(p.pending)
    }

    @Test
    fun staleHostMuteCannotUndoExplicitUnmuteInFlight() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        assertNull(p.onServerReported(true)) // confirmed muted on this connection
        assertNull(p.pending)

        p.onLocalChange(false) // user explicitly unmutes; frame sent, awaiting state
        assertFalse(p.muted)
        assertEquals(false, p.pending)

        // Old muted:true snapshot crossing the unmute is ignored (never re-mutes the user).
        assertNull(p.onServerReported(true))
        assertFalse(p.muted)
        assertEquals(false, p.pending)

        // Matching false confirms and clears pending.
        assertNull(p.onServerReported(false))
        assertFalse(p.muted)
        assertNull(p.pending)
    }

    @Test
    fun confirmedMuteIsReassertedAfterReconnectAndStillWaitsForMatch() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        assertNull(p.onServerReported(true))
        assertNull(p.pending)

        p.onSocketClosed()
        val frame = p.onSocketOpened()
        assertNotNull(frame)
        assertTrue(mutedOf(frame!!))
        assertEquals(true, p.pending)

        // The new socket's initial (pre-mute-frame) state false is stale and ignored.
        assertNull(p.onServerReported(false))
        assertTrue(p.muted)
        assertEquals(true, p.pending)
        assertNull(p.onServerReported(true))
        assertNull(p.pending)
        assertTrue(p.muted)
    }

    @Test
    fun redundantLocalToggleToAgreedValueDoesNotWaitForANoOpStateBroadcast() {
        val p = MuteSyncPolicy()
        assertEquals(true, p.onServerReported(true))
        assertNull(p.pending)
        p.onLocalChange(true) // same value the Host already reports
        assertTrue(p.muted)
        assertNull("Host treats an identical mute frame as a no-op and may not broadcast state", p.pending)
        // A real opposite toggle is still pending and protected.
        p.onLocalChange(false)
        assertEquals(false, p.pending)
        assertNull(p.onServerReported(true))
        assertFalse(p.muted)
    }

    @Test
    fun hostStateFrameCarriesExplicitAndEffectiveMuteAndFeedsThePolicy() {
        val parsed = ServerFrames.parse(
            """{"type":"state","state":"attached","callEpoch":3,"callId":"call-3","recoverable":false,""" +
                """"connectionId":7,"muted":true,"explicitMuted":true,"globalMuted":false}""",
        )
        assertTrue(parsed is ServerFrame.State)
        val state = parsed as ServerFrame.State
        assertEquals("attached", state.state)
        assertEquals(3, state.callEpoch)
        assertEquals("call-3", state.callId)
        assertEquals(true, state.muted)
        assertEquals(true, state.explicitMuted)
        assertEquals(false, state.globalMuted)

        val p = MuteSyncPolicy()
        assertEquals(true, p.onServerState(state.explicitMuted, state.muted))
        assertTrue(p.muted)
        assertTrue(p.uplinkMuted)
        assertNull(p.pending)

        // Host frame saying THIS connection's explicit mute is cleared is adopted.
        val ownFalse = ServerFrames.parse(
            """{"type":"state","state":"attached","connectionId":7,"muted":false,"explicitMuted":false,"globalMuted":false}""",
        ) as ServerFrame.State
        assertEquals(false, ownFalse.muted)
        assertEquals(false, ownFalse.explicitMuted)
        assertEquals(false, p.onServerState(ownFalse.explicitMuted, ownFalse.muted))
        assertFalse(p.muted)
        assertFalse(p.uplinkMuted)

        // Old Host shapes: no mute fields, or non-boolean values -> keep local state.
        val pOld = MuteSyncPolicy()
        pOld.onLocalChange(true)
        for (json in listOf(
            """{"type":"state","state":"attached"}""",
            """{"type":"state","state":"attached","muted":"true"}""",
            """{"type":"state","state":"attached","muted":1}""",
            """{"type":"state","state":"attached","muted":null}""",
            """{"type":"state","state":"attached","muted":true,"explicitMuted":"false"}""",
        )) {
            val old = ServerFrames.parse(json) as ServerFrame.State
            assertNull("wire=$json", old.explicitMuted)
            if (json.contains("\"muted\":true")) {
                // Only `muted` present (older per-connection Host): treated as explicit.
                assertEquals(true, old.muted)
                val legacyPolicy = MuteSyncPolicy()
                assertEquals(true, legacyPolicy.onServerState(old.explicitMuted, old.muted))
                assertTrue(legacyPolicy.muted)
                assertTrue(legacyPolicy.uplinkMuted)
            } else {
                assertNull("wire=$json", old.muted)
                assertNull(pOld.onServerState(old.explicitMuted, old.muted))
                assertTrue("wire=$json must never clear the local mute", pOld.muted)
                assertTrue(pOld.uplinkMuted)
            }
        }
    }

    @Test
    fun hostGlobalMuteGatesUplinkWithoutFlippingTheLocalExplicitSwitch() {
        val p = MuteSyncPolicy()
        // Desktop legacy global mute: effective muted=true, this connection's explicit=false.
        assertNull(p.onServerState(reportedExplicitMuted = false, reportedEffectiveMuted = true))
        assertFalse("global layer must not show up as the phone's own mute switch", p.muted)
        assertNull(p.pending)
        assertTrue("effective Host mute keeps the local capture gate closed", p.uplinkMuted)

        // Global layer lifted: the gate opens automatically on the next state frame.
        assertNull(p.onServerState(reportedExplicitMuted = false, reportedEffectiveMuted = false))
        assertFalse(p.muted)
        assertFalse(p.uplinkMuted)

        // A Host-initiated explicit mute still syncs the UI/gate.
        assertEquals(true, p.onServerState(reportedExplicitMuted = true, reportedEffectiveMuted = true))
        assertTrue(p.muted)
        assertTrue(p.uplinkMuted)
    }

    @Test
    fun explicitUnmuteWhileGlobalLayerActiveOnlyClearsOwnBitAndGateOpensWhenGlobalLifts() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        assertNull(p.onServerState(reportedExplicitMuted = true, reportedEffectiveMuted = true))
        assertNull(p.pending)
        assertTrue(p.muted)

        // User explicitly unmutes while the Host's global layer is active.
        p.onLocalChange(false)
        assertFalse(p.muted)
        assertEquals(false, p.pending)
        assertTrue("gate still honors the Host's effective mute", p.uplinkMuted)

        // Host confirms only this connection's explicit bit is cleared; effective stays true.
        assertNull(p.onServerState(reportedExplicitMuted = false, reportedEffectiveMuted = true))
        assertNull(p.pending)
        assertFalse(p.muted)
        assertTrue(p.uplinkMuted)

        // Global layer lifted later: no local toggle needed, the next state opens the gate.
        assertNull(p.onServerState(reportedExplicitMuted = false, reportedEffectiveMuted = false))
        assertFalse(p.muted)
        assertFalse(p.uplinkMuted)
    }

    @Test
    fun explicitLocalMuteSurvivesHostGlobalUnmute() {
        val p = MuteSyncPolicy()
        p.onLocalChange(true)
        assertNull(p.onServerState(reportedExplicitMuted = true, reportedEffectiveMuted = true))
        assertNull(p.pending)

        // Global layer active, then lifted: the explicit bit remains true on every frame.
        assertNull(p.onServerState(reportedExplicitMuted = true, reportedEffectiveMuted = true))
        assertNull(p.onServerState(reportedExplicitMuted = true, reportedEffectiveMuted = true))
        assertTrue(p.muted)
        assertTrue(p.uplinkMuted)
        assertNull(p.pending)
    }
}
