package com.example.kambus

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.ViewCompat
import androidx.webkit.WebViewAssetLoader
import com.google.firebase.messaging.FirebaseMessaging
import java.util.Locale

class MainActivity : ComponentActivity(), TextToSpeech.OnInitListener {

    private lateinit var webView: WebView
    private lateinit var sessionManager: SecureSessionManager
    private var tts: TextToSpeech? = null
    private var speechInput: SpeechInput? = null
    private var pendingSpeechLang: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    private var pendingGeoOrigin: String? = null
    private var pendingCameraRequest: PermissionRequest? = null
    private var lastWindowInsets: WindowInsetsCompat? = null
    private val pageFiles = PageFiles(this) { js -> runOnUiThread { webView.evaluateJavascript(js, null) } }

    /** The tapped notification, until the page of the signed-in user takes it. */
    private val tappedNotification = java.util.concurrent.atomic.AtomicReference<String?>()

    private val fcmReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val title = org.json.JSONObject.quote(intent?.getStringExtra("title") ?: "KAMBUS update")
            val message = org.json.JSONObject.quote(intent?.getStringExtra("message") ?: "You have a new notification.")
            webView.evaluateJavascript(
                "window.KambusNotify && KambusNotify.notify({type:'info',title:$title,message:$message}); window.KambusNotificationCenter && KambusNotificationCenter.refresh();",
                null
            )
        }
    }

    companion object {
        private const val TAG = "KAMBUS_WEBVIEW"
        private const val LOCATION_PERMISSION_REQUEST = 100
        private const val CAMERA_PERMISSION_REQUEST = 101
        private const val NOTIFICATION_PERMISSION_REQUEST = 102
        private const val MIC_PERMISSION_REQUEST = 103
    }

    inner class AndroidSessionBridge {
        @JavascriptInterface
        fun saveSession(token: String, role: String, userId: String, metadataJson: String?) {
            sessionManager.saveSession(token, role, userId, metadataJson)
        }

        @JavascriptInterface
        fun clearSession() {
            sessionManager.clearSession()
            tappedNotification.set(null)  // it was for the person who left
        }

        /** The notification that was tapped, as JSON, once. */
        @JavascriptInterface
        fun takeTappedNotification(): String? = tappedNotification.getAndSet(null)

        @JavascriptInterface
        fun isSessionValid(): Boolean {
            return sessionManager.isSessionValid()
        }

        @JavascriptInterface
        fun getSession(): String {
            return sessionManager.getSessionJson()
        }

        @JavascriptInterface
        fun getToken(): String? {
            return if (sessionManager.isSessionValid()) sessionManager.getToken() else null
        }

        @JavascriptInterface
        fun getRole(): String? {
            return if (sessionManager.isSessionValid()) sessionManager.getRole() else null
        }

        @JavascriptInterface
        fun getUserId(): String? {
            return if (sessionManager.isSessionValid()) sessionManager.getUserId() else null
        }

        @JavascriptInterface
        fun getDeviceId(): String {
            return sessionManager.getDeviceId()
        }
    }

    /**
     * Trip tracking for the driver page: keeps the screen on and starts the
     * background location service, so the bus keeps showing on students' maps
     * when the screen turns off or the driver opens another app.
     */
    inner class AndroidTripBridge {
        @JavascriptInterface
        fun startTracking(busId: Int): Boolean {
            if (busId <= 0 || !TripLocationService.hasLocationPermission(this@MainActivity)) return false
            runOnUiThread {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                try {
                    TripLocationService.start(this@MainActivity, busId)
                } catch (e: Exception) {
                    Log.w(TAG, "Could not start trip tracking service", e)
                }
            }
            return true
        }

        @JavascriptInterface
        fun stopTracking() {
            runOnUiThread {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                TripLocationService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun isTracking(): Boolean = TripLocationService.isRunning
    }

    inner class AndroidTTSBridge {
        @JavascriptInterface
        fun speak(text: String) {
            tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "kambus_tts")
        }

        /**
         * Speak in English, Telugu or Hindi. Returns false when the phone has no
         * voice for that language, so the page can fall back (or show text only).
         */
        @JavascriptInterface
        fun speakIn(text: String, lang: String): Boolean {
            val engine = tts ?: return false
            val locale = Locale.forLanguageTag(SpeechInput.languageTag(lang))
            val available = engine.isLanguageAvailable(locale)
            if (available < TextToSpeech.LANG_AVAILABLE) return false
            engine.language = locale
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "kambus_tts")
            return true
        }

        @JavascriptInterface
        fun isSpeaking(): Boolean {
            return tts?.isSpeaking ?: false
        }

        @JavascriptInterface
        fun stop() {
            tts?.stop()
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            runOnUiThread {
                promptNotificationPermissionIfNeeded()
            }
        }
    }

    /** Voice commands for the admin assistant: see SpeechInput. */
    inner class AndroidSpeechBridge {
        @JavascriptInterface
        fun isAvailable(): Boolean = SpeechRecognizer.isRecognitionAvailable(this@MainActivity)

        @JavascriptInterface
        fun start(lang: String) {
            runOnUiThread {
                tts?.stop()
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED
                ) {
                    speech().start(lang)
                } else {
                    pendingSpeechLang = lang
                    ActivityCompat.requestPermissions(
                        this@MainActivity,
                        arrayOf(Manifest.permission.RECORD_AUDIO),
                        MIC_PERMISSION_REQUEST
                    )
                }
            }
        }

        @JavascriptInterface
        fun stop() {
            runOnUiThread { speechInput?.stop() }
        }

        @JavascriptInterface
        fun cancel() {
            runOnUiThread { speechInput?.cancel() }
        }
    }

    private fun speech(): SpeechInput =
        speechInput ?: SpeechInput(this) { json -> sendSpeechEvent(json) }.also { speechInput = it }

    private fun sendSpeechEvent(json: String) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.KambusSpeech && window.KambusSpeech._event && window.KambusSpeech._event($json);",
                null
            )
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        sessionManager = SecureSessionManager(this)
        if (savedInstanceState == null) rememberTappedNotification(intent)
        ContextCompat.registerReceiver(
            this,
            fcmReceiver,
            IntentFilter(KambusMessagingService.ACTION_FCM_MESSAGE),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )

        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }

        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        val root = findViewById<View>(R.id.mainRoot)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            // The page ends where the keyboard starts. WebView is told that space is
            // already taken: newer versions would otherwise move the page up again.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            if (view.paddingBottom != keyboard) view.setPadding(0, 0, 0, keyboard)
            lastWindowInsets = insets
            pushWindowInsetsToPage(insets)
            if (keyboard > 0) insets.inset(0, 0, 0, keyboard) else insets
        }
        ViewCompat.requestApplyInsets(root)
        tts = TextToSpeech(this, this)

        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            getSharedPreferences("kambus", MODE_PRIVATE).edit().putString("fcm_token", token).apply()
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            // Pages are served by WebViewAssetLoader from
            // https://appassets.androidplatform.net/assets/, so no file:// or
            // content:// access is needed, and plain-http subresources are refused.
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = false
            loadWithOverviewMode = false
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
        }

        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.isHorizontalScrollBarEnabled = false
        webView.isVerticalScrollBarEnabled = false
        webView.setBackgroundColor(android.graphics.Color.TRANSPARENT)

        webView.addJavascriptInterface(AndroidTTSBridge(), "AndroidTTS")
        webView.addJavascriptInterface(AndroidSessionBridge(), "AndroidSession")
        webView.addJavascriptInterface(AndroidSpeechBridge(), "AndroidSpeech")
        webView.addJavascriptInterface(AndroidTripBridge(), "AndroidTrip")
        webView.addJavascriptInterface(pageFiles, "AndroidFiles")

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                // These pages have a navy top edge and need white status bar icons.
                WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars =
                    Uri.parse(url ?: "").lastPathSegment !in setOf("splash.html", "index.html", "admin.html")
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val url = request?.url ?: return null
                return assetLoader.shouldInterceptRequest(url)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url ?: return true
                return when (NavigationPolicy.decide(url.scheme, url.host, url.port, request.isForMainFrame)) {
                    NavigationPolicy.Action.IN_APP -> false
                    NavigationPolicy.Action.DIAL -> {
                        launchOutside(Intent(Intent.ACTION_DIAL, url), "phone dialer")
                        true
                    }
                    NavigationPolicy.Action.EXTERNAL -> {
                        // Outside pages never load here, where they could reach
                        // the native bridges and the stored login token.
                        launchOutside(
                            Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE),
                            "link"
                        )
                        true
                    }
                    NavigationPolicy.Action.BLOCK -> {
                        if (BuildConfig.DEBUG) {
                            Log.w(TAG, "Blocked a ${url.scheme}: navigation")
                        }
                        true
                    }
                }
            }

            private fun launchOutside(intent: Intent, what: String) {
                try {
                    startActivity(intent)
                } catch (e: Exception) {
                    if (BuildConfig.DEBUG) {
                        Log.e(TAG, "Unable to open $what: ${e.message}")
                    }
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                pushWindowInsetsToPage(lastWindowInsets)
                uploadStoredFcmToken()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (BuildConfig.DEBUG) {
                    Log.e(TAG, "WebView Error: ${error?.description} on URL: ${request?.url}")
                }
                super.onReceivedError(view, request, error)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams?
            ): Boolean = pageFiles.pick(params?.acceptTypes, callback)

            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) {
                    Log.d(TAG, "JS: ${consoleMessage.message()} | ${consoleMessage.sourceId()}:${consoleMessage.lineNumber()}")
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                val req = request ?: return
                val resources = req.resources ?: return
                val hasVideo = resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)

                if (!hasVideo) {
                    runOnUiThread { req.grant(resources) }
                    return
                }

                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    runOnUiThread { req.grant(resources) }
                    return
                }

                pendingCameraRequest = req
                runOnUiThread {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("Camera Access")
                        .setMessage("Camera access is needed to scan student bus passes.")
                        .setPositiveButton("Allow") { _, _ ->
                            ActivityCompat.requestPermissions(
                                this@MainActivity,
                                arrayOf(Manifest.permission.CAMERA),
                                CAMERA_PERMISSION_REQUEST
                            )
                        }
                        .setNegativeButton("Not Now") { _, _ ->
                            pendingCameraRequest?.deny()
                            pendingCameraRequest = null
                        }
                        .setOnCancelListener {
                            pendingCameraRequest?.deny()
                            pendingCameraRequest = null
                        }
                        .show()
                }
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    callback?.invoke(origin, true, false)
                    return
                }

                pendingGeoOrigin = origin
                pendingGeoCallback = callback

                AlertDialog.Builder(this@MainActivity)
                    .setTitle("Location Access")
                    .setMessage("Location access is needed to show your current stop and track campus buses in real time.")
                    .setPositiveButton("Allow") { _, _ ->
                        ActivityCompat.requestPermissions(
                            this@MainActivity,
                            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                            LOCATION_PERMISSION_REQUEST
                        )
                    }
                    .setNegativeButton("Not Now") { _, _ ->
                        pendingGeoCallback?.invoke(pendingGeoOrigin, false, false)
                        pendingGeoCallback = null
                        pendingGeoOrigin = null
                    }
                    .setOnCancelListener {
                        pendingGeoCallback?.invoke(pendingGeoOrigin, false, false)
                        pendingGeoCallback = null
                        pendingGeoOrigin = null
                    }
                    .show()
            }
        }

        webView.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/splash.html")

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (!::webView.isInitialized) {
                        finish()
                        return
                    }

                    webView.evaluateJavascript(
                        """
                        (function () {
                          // The driver page decides: close a pop-up, keep a live trip running, or exit.
                          if (typeof window.kambusHandleBack === 'function') {
                            try { return window.kambusHandleBack(); } catch (e) {}
                          }
                          var ids = ['waitModal', 'notTravellingModal', 'passModal'];
                          for (var i = 0; i < ids.length; i++) {
                            var element = document.getElementById(ids[i]);
                            if (element && !element.classList.contains('hidden')) {
                              element.classList.add('hidden');
                              return 'closed';
                            }
                          }
                          return 'root';
                        })();
                        """.trimIndent()
                    ) { result ->
                        when (result) {
                            "\"closed\"" -> Unit
                            // A trip is live: go to the home screen but keep tracking.
                            "\"background\"" -> moveTaskToBack(true)
                            else -> finish()
                        }
                    }
                }
            }
        )
    }

    override fun onStart() {
        super.onStart()
        TripLocationService.appVisible = true
    }

    override fun onStop() {
        TripLocationService.appVisible = false
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        pushWindowInsetsToPage(lastWindowInsets)
    }

    private fun pushWindowInsetsToPage(insets: WindowInsetsCompat?) {
        if (!::webView.isInitialized) return
        val activeInsets = insets
            ?: ViewCompat.getRootWindowInsets(webView)
            ?: ViewCompat.getRootWindowInsets(window.decorView)

        val density = resources.displayMetrics.density
        val statusBars = activeInsets?.getInsets(
            WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val systemBars = activeInsets?.getInsets(WindowInsetsCompat.Type.systemBars())
        val keyboardOpen = (activeInsets?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0) > 0

        val left = maxOf(statusBars?.left ?: 0, systemBars?.left ?: 0, activeInsets?.displayCutout?.safeInsetLeft ?: 0)
        val statusBarFallback = resources.getIdentifier("status_bar_height", "dimen", "android")
            .takeIf { it != 0 }
            ?.let { resources.getDimensionPixelSize(it) }
            ?: (28 * density).toInt()

        val rawTop = maxOf(
            statusBars?.top ?: 0,
            systemBars?.top ?: 0,
            activeInsets?.displayCutout?.safeInsetTop ?: 0,
            statusBarFallback
        )
        val top = if (rawTop > 0) rawTop else (32 * density).toInt()

        val right = maxOf(statusBars?.right ?: 0, systemBars?.right ?: 0, activeInsets?.displayCutout?.safeInsetRight ?: 0)
        // With the keyboard open the page already stops above it (see onCreate).
        val bottom = if (keyboardOpen) 0 else maxOf(
            statusBars?.bottom ?: 0,
            systemBars?.bottom ?: 0,
            activeInsets?.displayCutout?.safeInsetBottom ?: 0
        )
        fun cssPx(value: Int) = "${value / density}px"
        webView.evaluateJavascript(
            """(function(){
                var root = document.documentElement;
                root.style.setProperty('--safe-top','${cssPx(top)}');
                root.style.setProperty('--safe-right','${cssPx(right)}');
                root.style.setProperty('--safe-bottom','${cssPx(bottom)}');
                root.style.setProperty('--safe-left','${cssPx(left)}');
                root.classList.add('kambus-native-app');
                var wasOpen = root.classList.contains('kambus-keyboard');
                root.classList.toggle('kambus-keyboard', $keyboardOpen);
                if (wasOpen === $keyboardOpen) return;
                window.dispatchEvent(new Event('kambus-keyboard'));
                if ($keyboardOpen) setTimeout(function(){
                    var field = document.activeElement;
                    if (field && field.matches('input, textarea, select')) field.scrollIntoView({ block: 'center' });
                }, 150);
            })();""".trimIndent(),
            null
        )
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        when (requestCode) {
            LOCATION_PERMISSION_REQUEST -> {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                pendingGeoCallback?.invoke(pendingGeoOrigin, granted, false)
                pendingGeoCallback = null
                pendingGeoOrigin = null
            }
            CAMERA_PERMISSION_REQUEST -> {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    pendingCameraRequest?.grant(pendingCameraRequest?.resources)
                } else {
                    pendingCameraRequest?.deny()
                }
                pendingCameraRequest = null
            }
            NOTIFICATION_PERMISSION_REQUEST -> {
                // System notification setting updated
            }
            MIC_PERMISSION_REQUEST -> {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                val lang = pendingSpeechLang
                pendingSpeechLang = null
                if (granted && lang != null) {
                    speech().start(lang)
                } else {
                    sendSpeechEvent(SpeechInput.event("error", code = SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS,
                        message = SpeechInput.errorMessage(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS)))
                    sendSpeechEvent(SpeechInput.event("end"))
                }
            }
        }
    }

    private fun promptNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            val prefs = getSharedPreferences("kambus", MODE_PRIVATE)
            if (!prefs.getBoolean("notification_prompted", false)) {
                prefs.edit().putBoolean("notification_prompted", true).apply()
                AlertDialog.Builder(this)
                    .setTitle("Notifications")
                    .setMessage("Enable notifications to receive real-time bus arrival alerts and announcements.")
                    .setPositiveButton("Allow") { _, _ ->
                        ActivityCompat.requestPermissions(
                            this,
                            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                            NOTIFICATION_PERMISSION_REQUEST
                        )
                    }
                    .setNegativeButton("Not Now", null)
                    .show()
            }
        }
    }

    override fun onInit(status: Int) {
        if (status == TextToSpeech.SUCCESS) {
            tts?.language = Locale.US
        }
    }

    private fun uploadStoredFcmToken() {
        promptNotificationPermissionIfNeeded()
        val token = getSharedPreferences("kambus", MODE_PRIVATE).getString("fcm_token", null) ?: return
        val encoded = org.json.JSONObject.quote(token)
        webView.evaluateJavascript(
            """
            (function () {
              var jwt = (window.AndroidSession && typeof window.AndroidSession.getToken === 'function' && window.AndroidSession.getToken()) || localStorage.getItem('kambus_token');
              if (!jwt) return;
                fetch('https://kambus-backend.onrender.com/notifications/device-token', {
                method: 'POST', headers: {'Content-Type':'application/json','Authorization':'Bearer ' + jwt},
                body: JSON.stringify({token: $encoded, platform: 'android'})
              }).catch(function (error) {});
            })();
            """.trimIndent(),
            null
        )
    }

    override fun onPause() {
        // Never keep the microphone open once the app is in the background.
        speechInput?.cancel()
        super.onPause()
    }

    /** The app was open already: the page stays, and shows what was tapped. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!rememberTappedNotification(intent)) return
        webView.evaluateJavascript("window.KambusNotificationCenter && KambusNotificationCenter.openTapped();", null)
    }

    private fun rememberTappedNotification(intent: Intent?): Boolean {
        // Opened again from the list of recent apps, the old intent comes along.
        if (intent == null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        val extras = intent.extras ?: return false
        val data = NotificationTap.data(extras.keySet().associateWith { extras.getString(it) }) ?: return false
        tappedNotification.set(org.json.JSONObject(data).toString())
        return true
    }

    override fun onDestroy() {
        speechInput?.cancel()
        speechInput = null
        tts?.stop()
        tts?.shutdown()
        tts = null
        unregisterReceiver(fcmReceiver)
        super.onDestroy()
    }
}
