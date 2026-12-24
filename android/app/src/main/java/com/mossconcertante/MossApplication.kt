package com.mossconcertante

import android.app.Application
import android.content.Context
import com.mossconcertante.audio.MicRouteManager
import com.mossconcertante.call.CallRuntime
import com.mossconcertante.data.SecureSettings
import com.mossconcertante.net.MossApi

/** Process-wide container shared by the Activity/ViewModel and the foreground service. */
class AppContainer(context: Context) {
    val settings: SecureSettings = SecureSettings(context)
    val runtime: CallRuntime = CallRuntime()
    val api: MossApi = MossApi()
    /** Process-wide microphone catalog / selection persistence / Bluetooth SCO routing. */
    val micRoutes: MicRouteManager = MicRouteManager(context, settings)
}

class MossApplication : Application() {
    val container: AppContainer by lazy(LazyThreadSafetyMode.SYNCHRONIZED) { AppContainer(this) }
}
