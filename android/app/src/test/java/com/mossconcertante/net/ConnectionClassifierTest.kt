package com.mossconcertante.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

class ConnectionClassifierTest {

    @Test
    fun tlsHostnameAndCertificateFailuresAreTerminalNotEndlessReconnect() {
        val hostname = ConnectionClassifier.classify(null, null, SSLPeerUnverifiedException("Hostname wrong.example not verified"))
        assertTrue(hostname is ConnectionClassification.Terminal)
        hostname as ConnectionClassification.Terminal
        assertFalse(hostname.tokenInvalid)
        assertFalse(hostname.forbidden)
        assertTrue(hostname.message.contains("TLS"))
        assertTrue(hostname.message.contains("SSLPeerUnverifiedException"))

        val certPath = ConnectionClassifier.classify(null, null, SSLHandshakeException("PKIX path building failed").apply {
            initCause(CertPathValidatorException("untrusted chain"))
        })
        assertTrue(certPath is ConnectionClassification.Terminal)
        assertTrue((certPath as ConnectionClassification.Terminal).message.contains("证书"))

        val cert = ConnectionClassifier.classify(null, null, IOException("wrapped").apply {
            initCause(SSLHandshakeException("bad cert").apply { initCause(CertificateException("expired")) })
        })
        assertTrue(cert is ConnectionClassification.Terminal)
        assertTrue((cert as ConnectionClassification.Terminal).message.contains("证书"))

        val ssl = ConnectionClassifier.classify(null, null, SSLException("protocol mismatch"))
        assertTrue(ssl is ConnectionClassification.Terminal)
        assertTrue((ssl as ConnectionClassification.Terminal).message.contains("TLS"))
    }

    @Test
    fun transientTransportErrorsAreRetryWithDiagnosticNote() {
        val timeout = ConnectionClassifier.classify(null, null, SocketTimeoutException("read timed out"))
        assertTrue(timeout is ConnectionClassification.Retry)
        assertTrue((timeout as ConnectionClassification.Retry).note.contains("超时"))

        val dns = ConnectionClassifier.classify(null, null, UnknownHostException("100.64.0.9"))
        assertTrue(dns is ConnectionClassification.Retry)
        assertTrue((dns as ConnectionClassification.Retry).note.contains("解析"))

        val refused = ConnectionClassifier.classify(null, null, ConnectException("Connection refused"))
        assertTrue(refused is ConnectionClassification.Retry)
        assertTrue((refused as ConnectionClassification.Retry).note.contains("拒绝"))

        val generic = ConnectionClassifier.classify(null, null, IOException("connection reset"))
        assertEquals(ConnectionClassification.Retry("网络错误（IOException）"), generic)
        assertEquals(ConnectionClassification.Retry("网络连接中断"), ConnectionClassifier.classify(null, null, null))
    }

    @Test
    fun httpStatusClassificationKeepsAuthTerminalAndCarriesRetryNotes() {
        val auth = ConnectionClassifier.classify(401, null, null) as ConnectionClassification.Terminal
        assertTrue(auth.tokenInvalid)
        assertFalse(auth.forbidden)

        val forbidden = ConnectionClassifier.classify(403, null, null) as ConnectionClassification.Terminal
        assertTrue(forbidden.forbidden)
        assertFalse(forbidden.tokenInvalid)

        for (code in listOf(404, 405, 400, 429)) {
            assertTrue("HTTP $code should be terminal", ConnectionClassifier.classify(code, null, null) is ConnectionClassification.Terminal)
        }
        assertEquals(
            ConnectionClassification.Retry("网关暂时不可用（503）"),
            ConnectionClassifier.classify(503, null, null),
        )
        assertEquals(
            ConnectionClassification.Retry("握手失败（HTTP 502）"),
            ConnectionClassifier.classify(502, null, null),
        )
    }

    @Test
    fun closeCodeClassificationKeeps4401TerminalAndNotesRetryReasons() {
        val unauth = ConnectionClassifier.classify(null, 4401, null) as ConnectionClassification.Terminal
        assertTrue(unauth.tokenInvalid)
        assertEquals(
            ConnectionClassification.Retry("网关正在重启（1001）"),
            ConnectionClassifier.classify(null, 1001, null),
        )
        assertEquals(
            ConnectionClassification.Retry("消息过大（1009）"),
            ConnectionClassifier.classify(null, 1009, null),
        )
        assertEquals(
            ConnectionClassification.Retry("连接已关闭（1006）"),
            ConnectionClassifier.classify(null, 1006, null),
        )
    }

    @Test
    fun httpResponseWinsOverTlsErrorSoHandshakeAuthCodesRemainTerminal() {
        // An HTTP 403 response may carry a TLS-related cause in exotic setups; status wins.
        val result = ConnectionClassifier.classify(403, null, SSLPeerUnverifiedException("x"))
        assertTrue(result is ConnectionClassification.Terminal)
        assertTrue((result as ConnectionClassification.Terminal).forbidden)
        // HTTP 503 still retries with its note.
        assertEquals(
            ConnectionClassification.Retry("网关暂时不可用（503）"),
            ConnectionClassifier.classify(503, null, SSLException("ignored")),
        )
    }
}
