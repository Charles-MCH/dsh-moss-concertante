package com.mossconcertante.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * L-2: the persisted A/B experiment switch is committed synchronously, a read failure falls
 * back to variant A (with the failure visible in diagnostics), a failed write never notifies
 * listeners or flips the effective value, unchanged values do not notify, and listeners can be
 * added/removed safely.
 */
class HeadsetPlaybackUsageSettingsTest {

    private class FakeStore(
        var stored: Boolean? = false,
        var failRead: Boolean = false,
        var writeResult: Boolean = true,
        /** Simulates a store that reports success but does not actually persist. */
        var lieOnWrite: Boolean = false,
    ) : HeadsetPlaybackUsageStore {
        var writes: Int = 0
            private set
        var lastWritten: Boolean? = null
            private set

        override fun read(): Boolean? {
            if (failRead) throw IllegalStateException("preferences unreadable")
            return stored
        }

        override fun write(enabled: Boolean): Boolean {
            writes++
            lastWritten = enabled
            if (!writeResult) return false
            if (!lieOnWrite) stored = enabled
            return true
        }
    }

    @Test
    fun defaultIsVariantAAndReadSuccessIsReported() {
        val store = FakeStore()
        val core = HeadsetPlaybackUsageSettingsCore()
        assertFalse("default OFF = variant A (USAGE_MEDIA)", core.isVoiceCommunication(store))
        val snap = core.snapshot(store)
        assertFalse(snap.voiceCommunication)
        assertTrue(snap.readOk)
        assertTrue(snap.lastWriteOk)
    }

    @Test
    fun settingPersistsSynchronouslyAndNotifiesOnlyOnRealChange() {
        val store = FakeStore()
        val core = HeadsetPlaybackUsageSettingsCore()
        var notifications = 0
        core.addListener { notifications++ }

        assertTrue("commit success", core.setVoiceCommunication(store, true))
        assertEquals("exactly one synchronous write", 1, store.writes)
        assertEquals(true, store.lastWritten)
        assertEquals("durable layer holds B", true, store.stored)
        assertEquals("listener notified once", 1, notifications)
        assertTrue(core.isVoiceCommunication(store))

        // changed == false: no write and NO notification.
        assertTrue(core.setVoiceCommunication(store, true))
        assertEquals("unchanged value must not write again", 1, store.writes)
        assertEquals("unchanged value must not notify", 1, notifications)

        // Back to A writes and notifies once.
        assertTrue(core.setVoiceCommunication(store, false))
        assertEquals(2, store.writes)
        assertEquals(false, store.stored)
        assertEquals(2, notifications)
        assertFalse(core.isVoiceCommunication(store))
    }

    @Test
    fun readFailureFallsBackToVariantAAndIsVisibleInTheSnapshot() {
        val store = FakeStore(stored = true, failRead = true)
        val core = HeadsetPlaybackUsageSettingsCore()
        assertFalse("read failure -> default variant A", core.isVoiceCommunication(store))
        val snap = core.snapshot(store)
        assertFalse(snap.voiceCommunication)
        assertFalse("read failure is reported", snap.readOk)

        // A null result (not an exception) is also a read failure -> A.
        val nullStore = FakeStore(stored = null)
        assertFalse(core.isVoiceCommunication(nullStore))
        assertFalse(core.snapshot(nullStore).readOk)
    }

    @Test
    fun failedCommitNeverFlipsTheEffectiveValueOrNotifies() {
        val store = FakeStore(stored = false, writeResult = false)
        val core = HeadsetPlaybackUsageSettingsCore()
        var notifications = 0
        core.addListener { notifications++ }

        assertFalse("failed commit reported", core.setVoiceCommunication(store, true))
        assertEquals(0, notifications)
        assertFalse("in-memory effective value stays A", core.isVoiceCommunication(store))
        val snap = core.snapshot(store)
        assertFalse(snap.voiceCommunication)
        assertFalse("write failure is reported in diagnostics", snap.lastWriteOk)

        // A store that claims success without persisting is caught by the read-back check.
        val lieStore = FakeStore(stored = false, lieOnWrite = true)
        assertFalse(core.setVoiceCommunication(lieStore, true))
        assertEquals("still no notification", 0, notifications)
        assertFalse(core.isVoiceCommunication(lieStore))
        assertFalse(core.snapshot(lieStore).lastWriteOk)

        // A later successful commit clears the failure state.
        val okStore = FakeStore(stored = false)
        assertTrue(core.setVoiceCommunication(okStore, true))
        assertEquals(1, notifications)
        assertTrue(core.snapshot(okStore).lastWriteOk)
    }

    @Test
    fun listenersCanBeRemovedAndAThrowingListenerDoesNotBreakTheToggle() {
        val store = FakeStore()
        val core = HeadsetPlaybackUsageSettingsCore()
        var good = 0
        val bad: () -> Unit = { throw IllegalStateException("listener boom") }
        val first: () -> Unit = { good++ }
        core.addListener(bad)
        core.addListener(first)
        assertTrue(core.setVoiceCommunication(store, true))
        assertEquals("throwing listener must not stop the others", 1, good)

        core.removeListener(first)
        core.removeListener(bad)
        assertTrue(core.setVoiceCommunication(store, false))
        assertEquals("removed listener is no longer notified", 1, good)
    }
}
