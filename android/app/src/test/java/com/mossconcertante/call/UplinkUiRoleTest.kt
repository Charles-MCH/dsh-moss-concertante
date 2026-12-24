package com.mossconcertante.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * fix-mute-ux: UI-only mapping of the Host's client-safe uplink summary
 * (`state.connectionId` + `state.uplink{selectedConnectionId,mode}`) to
 * "who is actually feeding MOSS right now". No arbitration/mute semantics here.
 */
class UplinkUiRoleTest {

    @Test
    fun roleMappingCoversLocalOtherNoneAndUnknown() {
        // This connection (7) is selected -> LOCAL.
        assertEquals(UplinkUiRole.LOCAL, uplinkUiRole(7, 7, "single"))
        assertEquals(UplinkUiRole.LOCAL, uplinkUiRole(7, 7, "arbitrated"))
        // Another connection is selected -> OTHER (e.g. phone muted, PC still uplinking).
        assertEquals(UplinkUiRole.OTHER, uplinkUiRole(7, 3, "single"))
        assertEquals(UplinkUiRole.OTHER, uplinkUiRole(7, 3, "arbitrated"))
        // Nothing selected (all muted, or no source chosen yet) -> NONE.
        assertEquals(UplinkUiRole.NONE, uplinkUiRole(7, null, "single"))
        assertEquals(UplinkUiRole.NONE, uplinkUiRole(7, 3, "none"))
        // Old Host / no state yet / malformed mode -> UNKNOWN (never invent a source).
        assertEquals(UplinkUiRole.UNKNOWN, uplinkUiRole(null, null, null))
        assertEquals(UplinkUiRole.UNKNOWN, uplinkUiRole(null, 7, "single"))
        assertEquals(UplinkUiRole.UNKNOWN, uplinkUiRole(7, 7, null))
        assertEquals(UplinkUiRole.UNKNOWN, uplinkUiRole(7, 7, "winner"))
    }

    @Test
    fun mutedPhoneWithOtherDeviceUplinkingIsSurfacedExplicitly() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()

        // Host state frame: phone is connection 7 (explicitly muted), PC is connection 3 and is the
        // single selected source. Only ids + mode cross the wire.
        runtime.onUplinkSelection(7, 3, "single")
        runtime.setMuted(true)
        var state = runtime.state.value
        assertEquals(7, state.connectionId)
        assertEquals(3, state.uplinkSelectedConnectionId)
        assertEquals("single", state.uplinkMode)
        assertEquals(UplinkUiRole.OTHER, state.uplinkRole)
        assertTrue("muted locally while another device still uplinks must be visible", state.mutedWhileOtherUplink)
        assertEquals(
            UplinkUiRole.OTHER,
            uplinkUiRole(state.connectionId, state.uplinkSelectedConnectionId, state.uplinkMode),
        )

        // Unmuting with the same source: other device still uplinks, but no muted-while-other hint.
        runtime.setMuted(false)
        state = runtime.state.value
        assertEquals(UplinkUiRole.OTHER, state.uplinkRole)
        assertFalse(state.mutedWhileOtherUplink)

        // Host hands the source back to this phone: LOCAL, even while muted no longer relevant.
        runtime.onUplinkSelection(7, 7, "single")
        runtime.setMuted(true)
        state = runtime.state.value
        assertEquals(UplinkUiRole.LOCAL, state.uplinkRole)
        assertFalse("local muted is not the 'other device still uplinking' case", state.mutedWhileOtherUplink)

        // All muted / nothing selected -> NONE.
        runtime.onUplinkSelection(7, null, "none")
        assertEquals(UplinkUiRole.NONE, runtime.state.value.uplinkRole)
        assertFalse(runtime.state.value.mutedWhileOtherUplink)
    }

    @Test
    fun transportLossAndSessionEndClearConnectionScopedUplinkSummary() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        runtime.onUplinkSelection(7, 3, "single")
        runtime.setMuted(true)
        assertEquals(UplinkUiRole.OTHER, runtime.state.value.uplinkRole)

        runtime.onTransportDropped()
        assertNull(runtime.state.value.connectionId)
        assertNull(runtime.state.value.uplinkSelectedConnectionId)
        assertNull(runtime.state.value.uplinkMode)
        assertEquals(UplinkUiRole.UNKNOWN, runtime.state.value.uplinkRole)
        assertFalse(runtime.state.value.mutedWhileOtherUplink)

        runtime.onConnected()
        runtime.onUplinkSelection(7, 3, "single")
        runtime.onSessionStopped()
        assertNull(runtime.state.value.connectionId)
        assertNull(runtime.state.value.uplinkSelectedConnectionId)
        assertNull(runtime.state.value.uplinkMode)
    }

    @Test
    fun oldHostWithoutUplinkLeavesTheSummaryUnknownAndASelectionUpdateReplacesIt() {
        val runtime = CallRuntime()
        runtime.onSessionStarting()
        runtime.onConnected()
        // Old Host: state frame has no uplink -> CallSession passes no call; the role stays UNKNOWN.
        assertEquals(UplinkUiRole.UNKNOWN, runtime.state.value.uplinkRole)

        // A later new-Host frame fills the summary.
        runtime.onUplinkSelection(7, 7, "single")
        assertEquals(UplinkUiRole.LOCAL, runtime.state.value.uplinkRole)

        // A report with a null mode is ignored (never clears a known summary by accident).
        runtime.onUplinkSelection(7, 3, null)
        assertEquals(UplinkUiRole.LOCAL, runtime.state.value.uplinkRole)
    }
}
