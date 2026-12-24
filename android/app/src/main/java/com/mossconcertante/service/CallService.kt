package com.mossconcertante.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.mossconcertante.MainActivity
import com.mossconcertante.MossApplication
import com.mossconcertante.R
import com.mossconcertante.call.CallRuntime
import com.mossconcertante.call.CallSetupPhase
import com.mossconcertante.call.CallSession
import com.mossconcertante.call.CallUiState
import com.mossconcertante.call.TransportPhase
import com.mossconcertante.protocol.AddressResult
import com.mossconcertante.protocol.HostAddress
import com.mossconcertante.protocol.TokenRules
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Foreground call service (`foregroundServiceType="microphone|mediaPlayback"`).
 *
 * Started ONLY by MainActivity after the user taps "连接并开始通话" and after the runtime
 * permissions have been granted (RECORD_AUDIO, and POST_NOTIFICATIONS on Android 13+).
 * Carries microphone capture, AudioTrack playback and the WebSocket so the call keeps
 * running with the screen off / app in background.
 *
 * Version compatibility:
 *  - Android 14+ (API 34+): calls startForeground(id, notification, type = MICROPHONE |
 *    MEDIA_PLAYBACK); requires the FOREGROUND_SERVICE_MICROPHONE and
 *    FOREGROUND_SERVICE_MEDIA_PLAYBACK normal permissions declared in the manifest.
 *  - Android 11–13 (API 30–33) and older: plain startForeground(id, notification); the
 *    manifest type still applies where known and only the runtime RECORD_AUDIO permission
 *    is needed. No foreground-service-type permission exists on these releases.
 *
 * Hang-up: the notification "挂断" action (ACTION_STOP) and the in-app hang-up button are
 * explicit user hang-ups. [stopCall] calls [CallSession.hangup], which first fires a
 * best-effort `POST /control/call.stop {"stopHost":true}` (bounded, independent IO scope)
 * and ALWAYS tears down local audio/socket/service. Fatal errors and system-initiated
 * destruction only call [CallSession.shutdown] and never stop the shared Host call.
 *
 * The ongoing notification shows connection state only — never tokens or transcripts — and
 * offers 静音/取消静音, 打断 and 挂断 actions.
 */
class CallService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var container: com.mossconcertante.AppContainer
    private lateinit var runtime: CallRuntime
    private var session: CallSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foregroundStarted = false
    private var notificationPosted = false

    override fun onCreate() {
        super.onCreate()
        container = (application as MossApplication).container
        runtime = container.runtime
        createNotificationChannel()
        scope.launch {
            runtime.state.collect { state ->
                if (foregroundStarted) postNotification(state)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> startCall()
            ACTION_STOP -> stopCall()
            ACTION_SET_MUTE -> {
                val target = intent?.getBooleanExtra(EXTRA_MUTED, !runtime.state.value.muted) ?: !runtime.state.value.muted
                val s = session
                if (s != null) {
                    s.setMuted(target)
                } else {
                    // Stale PendingIntent after the session ended: never leave a
                    // session-less background service alive.
                    runtime.setMuted(target)
                    stopSelf()
                }
            }
            ACTION_INTERRUPT -> {
                val s = session
                if (s != null) {
                    s.interrupt()
                } else {
                    stopSelf()
                }
            }
            ACTION_RESUME_PLAYBACK -> {
                // Sent explicitly by the "恢复播放" button and by MainActivity.onResume
                // (app back in the foreground). A missing session means this PendingIntent is
                // stale (call already ended): stop the session-less service instead of
                // keeping an empty background foreground-service alive.
                val s = session
                if (s != null) {
                    s.resumePlayback()
                } else {
                    stopSelf()
                }
            }
            null -> {
                // Never auto-start capture from a null/restarted intent.
                stopSelf()
            }
            else -> stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun startCall() {
        if (session != null) {
            // Already active; make sure we are (still) foreground and treat the user
            // returning/starting again as a foreground resume attempt for audio focus.
            if (!foregroundStarted) promoteToForeground(buildNotification(runtime.state.value))
            session?.resumePlayback()
            return
        }
        runtime.onSessionStarting()

        val endpoint = when (val parsed = HostAddress.parse(container.settings.address)) {
            is AddressResult.Valid -> parsed.endpoint
            is AddressResult.Invalid -> {
                failBeforeStart("Host 地址无效：${parsed.message}")
                return
            }
        }
        val token = container.settings.token
        TokenRules.validate(token)?.let {
            failBeforeStart("访问令牌无效：$it")
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            failBeforeStart("未授予麦克风权限（RECORD_AUDIO），无法开始采集。")
            return
        }
        if (!promoteToForeground(buildNotification(runtime.state.value))) {
            failBeforeStart("系统拒绝启动麦克风前台服务，请保持应用在前台并重试。")
            return
        }
        acquireWakeLock()
        val newSession = CallSession(
            context = this,
            runtime = runtime,
            endpoint = endpoint,
            token = token,
            onFatal = { stopSelfSafely() },
            api = container.api,
            micRoutes = container.micRoutes,
        )
        session = newSession
        newSession.start()
    }

    private fun failBeforeStart(message: String) {
        runtime.onTerminalError(message, tokenInvalid = false, forbidden = false)
        stopSelf()
    }

    private fun stopSelfSafely() {
        stopSelf()
    }

    private fun stopCall() {
        // Explicit user hang-up (UI button or notification action): ends the shared Host
        // call best-effort (POST /control/call.stop {"stopHost":true}) and always cleans
        // up locally. CallSession.hangup() launches the HTTP request on its own IO scope
        // before tearing down local resources, so stopping the service cannot cancel it.
        val s = session
        session = null
        try {
            s?.hangup()
        } catch (_: Exception) {
            // ignore
        }
        releaseWakeLock()
        stopForegroundQuietly()
        stopSelf()
    }

    override fun onDestroy() {
        val s = session
        session = null
        try {
            // Local teardown only. System-initiated destruction, fatal errors or a killed
            // task must never stop the shared Host call (no call.stop {"stopHost":true}).
            s?.shutdown()
        } catch (_: Exception) {
            // ignore
        }
        releaseWakeLock()
        stopForegroundQuietly()
        runtime.onSessionStopped(preserveError = true)
        scope.cancel()
        super.onDestroy()
    }

    // ---- Foreground / notification ---------------------------------------------------

    private fun createNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_call),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_channel_call_desc)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    /**
     * Android 14+ uses the typed overload with BOTH microphone and mediaPlayback types
     * (playback of replies is a media playback task; the manifest declares both
     * permissions). Android 11–13 (and 8–10) use the plain overload because the typed
     * foreground-service permissions only exist from API 34.
     */
    private fun promoteToForeground(notification: Notification): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                @Suppress("DEPRECATION")
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
            notificationPosted = true
            true
        } catch (_: Exception) {
            // ForegroundServiceStartNotAllowedException (API 31+), SecurityException, ...
            false
        }
    }

    private fun stopForegroundQuietly() {
        if (foregroundStarted) {
            foregroundStarted = false
            notificationPosted = false
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // ignore
            }
        }
        try {
            NotificationManagerCompat.from(this).cancel(NOTIFICATION_ID)
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun buildNotification(state: CallUiState): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            REQ_CONTENT,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val muteLabel = if (state.muted) getString(R.string.notification_action_unmute) else getString(R.string.notification_action_mute)
        val muteIntent = PendingIntent.getService(
            this,
            REQ_MUTE,
            Intent(this, CallService::class.java).setAction(ACTION_SET_MUTE).putExtra(EXTRA_MUTED, !state.muted),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val interruptIntent = PendingIntent.getService(
            this,
            REQ_INTERRUPT,
            Intent(this, CallService::class.java).setAction(ACTION_INTERRUPT),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val hangupIntent = PendingIntent.getService(
            this,
            REQ_HANGUP,
            Intent(this, CallService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_mic)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(notificationStatusText(state))
            .setStyle(NotificationCompat.BigTextStyle().bigText(notificationStatusText(state)))
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, muteLabel, muteIntent)
            .addAction(0, "打断", interruptIntent)
            .addAction(0, getString(R.string.notification_action_hangup), hangupIntent)
            .build()
    }

    private fun notificationStatusText(state: CallUiState): String {
        val base = when (state.setup) {
            CallSetupPhase.CONNECTING_TRANSPORT -> when (state.phase) {
                TransportPhase.RECONNECTING ->
                    "连接中断，第 ${state.reconnectAttempt} 次重连（${(state.reconnectDelayMs / 1000).coerceAtLeast(1)} 秒后）"
                else -> "正在连接 Host…"
            }
            CallSetupPhase.STARTING_HOST -> when (state.phase) {
                TransportPhase.RECONNECTING -> "正在启动 Host 通话（连接中断，重连中）…"
                else -> "正在启动 Host 通话（请求 Host 建立/加入 MOSS 会话）…"
            }
            CallSetupPhase.ACTIVE -> when (state.phase) {
                TransportPhase.RECONNECTING ->
                    "通话中 · 连接中断，第 ${state.reconnectAttempt} 次重连（${(state.reconnectDelayMs / 1000).coerceAtLeast(1)} 秒后）"
                TransportPhase.CONNECTED -> {
                    val call = when (state.callState) {
                        "idle" -> "Host 未在通话"
                        "connecting" -> "Host 正在附着会话…"
                        "attached" -> "通话中"
                        "paused" -> "服务端待机"
                        "reconnecting" -> "Host 上游重连中"
                        "offline" -> "Host 上游离线"
                        "error" -> "Host 通话错误态"
                        null -> "已连接，等待状态快照…"
                        else -> state.callState
                    }
                    if (state.snapshotReceived) call else "已连接，同步状态…"
                }
                else -> "通话中"
            }
            CallSetupPhase.IDLE -> when (state.phase) {
                TransportPhase.IDLE -> "正在准备…"
                TransportPhase.CONNECTING -> "正在连接 Host…"
                TransportPhase.RECONNECTING -> "连接中断，重连中…"
                TransportPhase.CONNECTED -> "已连接，正在准备…"
            }
        }
        val extras = ArrayList<String>()
        if (state.joinedExistingCall) extras.add("已加入 Host 上已有的通话")
        if (state.muted) extras.add("已静音（不上行麦克风）")
        if (state.playbackActive) extras.add("正在播放回复")
        if (state.hasPendingInteractions) extras.add("有 ${state.interactions.size} 个待处理交互，请打开应用处理")
        if (state.lastError != null && state.phase == TransportPhase.IDLE) extras.add("连接已结束")
        if (state.setup == CallSetupPhase.ACTIVE) {
            // Compact on-device audio diagnostics in the ongoing notification (counts and
            // state only — never audio content or tokens) so a real-device test can pull
            // down the shade to tell "no frames / no track / no focus / volume 0" apart.
            val track = when (state.createTrackSuccess) {
                true -> "成功"
                false -> "失败"
                null -> "未尝试"
            }
            val volume = state.mediaVolume?.let { v ->
                state.mediaVolumeMax?.let { max -> "$v/$max" } ?: v.toString()
            } ?: "—"
            extras.add(
                "音频：帧${state.receivedAudioFrames} 建轨$track 焦点${state.focusRequestResult?.name ?: "—"}" +
                    " 重试${state.focusRetryCount} 音量$volume",
            )
        }
        return if (extras.isEmpty()) base else "$base · ${extras.joinToString(" · ")}"
    }

    private fun postNotification(state: CallUiState) {
        if (!foregroundStarted) return
        try {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification(state))
            notificationPosted = true
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS denied on Android 13+: the foreground service still runs,
            // but its notification may only be visible in the system Task Manager.
        } catch (_: Exception) {
            // Never let notification updates crash the call.
        }
    }

    // ---- Wake lock (held only during an active call) ---------------------------------

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MossConcertante:call")
            lock.setReferenceCounted(false)
            lock.acquire()
            wakeLock = lock
        } catch (_: Exception) {
            // Missing WAKE_LOCK is non-fatal for foreground execution.
        }
    }

    private fun releaseWakeLock() {
        val lock = wakeLock
        wakeLock = null
        if (lock != null) {
            try {
                if (lock.isHeld) lock.release()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    companion object {
        const val ACTION_START = "com.mossconcertante.action.START_CALL"
        const val ACTION_STOP = "com.mossconcertante.action.STOP_CALL"
        const val ACTION_SET_MUTE = "com.mossconcertante.action.SET_MUTE"
        const val ACTION_INTERRUPT = "com.mossconcertante.action.INTERRUPT"
        const val ACTION_RESUME_PLAYBACK = "com.mossconcertante.action.RESUME_PLAYBACK"
        const val EXTRA_MUTED = "muted"

        private const val CHANNEL_ID = "moss_call"
        private const val NOTIFICATION_ID = 1001
        private const val REQ_CONTENT = 1
        private const val REQ_MUTE = 2
        private const val REQ_INTERRUPT = 3
        private const val REQ_HANGUP = 4
    }
}
