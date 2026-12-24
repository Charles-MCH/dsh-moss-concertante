package com.mossconcertante.audio

import com.mossconcertante.net.ConnectionGenerations
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackGenerationTest {

    @Test
    fun generationsAreProcessWideMonotonicAndNeverReusedAcrossSessions() {
        val g1 = ConnectionGenerations.next()
        val g2 = ConnectionGenerations.next()
        val g3 = ConnectionGenerations.next()
        assertTrue(g1 > 0)
        assertTrue(g2 > g1)
        assertTrue(g3 > g2)
        // Simulating a new WebSocket instance / new call session keeps increasing: the same
        // value can never be mistaken for an earlier connection.
        val freshSession = ConnectionGenerations.next()
        assertTrue(freshSession > g3)
        assertNotEquals(freshSession, g1)
        assertNotEquals(freshSession, g3)
    }

    @Test
    fun allocationsStayUniqueAndIncreasingUnderConcurrency() {
        val threads = 4
        val perThread = 250
        val start = ConnectionGenerations.next()
        val results = java.util.Collections.synchronizedList(ArrayList<Long>())
        val workers = (0 until threads).map {
            Thread {
                repeat(perThread) { results.add(ConnectionGenerations.next()) }
            }
        }
        workers.forEach { it.start() }
        workers.forEach { it.join() }
        assertEquals(threads * perThread, results.size)
        assertEquals(results.size, results.toSet().size)
        assertTrue(results.all { it > start })
    }

    @Test
    fun ownsOnlyTheCurrentGenerationAndNeverTheNoGenerationSentinel() {
        val g = PlaybackGeneration()
        assertEquals(PlaybackGeneration.NONE, g.current)
        assertFalse(g.owns(PlaybackGeneration.NONE))
        assertFalse(g.owns(0))
        assertFalse(g.owns(1))

        assertTrue(g.connect(ConnectionGenerations.next()))
        val first = g.current
        assertTrue(g.owns(first))
        assertFalse(g.owns(first + 1))

        // Reconnect installs a different generation: the old one is no longer owner.
        val second = ConnectionGenerations.next()
        assertTrue(g.connect(second))
        assertFalse(g.owns(first))
        assertTrue(g.owns(second))

        // Disconnect: nothing owns playback until the next connect.
        g.disconnect()
        assertFalse(g.owns(second))
        assertEquals(PlaybackGeneration.NONE, g.current)
    }

    @Test
    fun reconnectWithSameGenerationReturnsChangedFalseAndRejectsInvalidGeneration() {
        val g = PlaybackGeneration()
        val gen = ConnectionGenerations.next()
        assertTrue(g.connect(gen))
        assertFalse(g.connect(gen))
        try {
            g.connect(0)
            throw AssertionError("generation 0 must be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }
}
