package com.example.kambus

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
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import kotlin.math.roundToInt

/**
 * Keeps the bus location flowing while a trip is active and the driver app is
 * not on screen (screen off, another app opened, app swiped away).
 *
 * The WebView stops getting GPS fixes as soon as it is hidden, so without this
 * the bus froze on students' maps and the server ended the trip after two
 * minutes without a location. While the app is visible the page sends the
 * location itself; this service only sends while [appVisible] is false, so
 * the two never send at the same time.
 */
class TripLocationService : Service(), LocationListener {

    companion object {
        private const val TAG = "KAMBUS_TRIP_GPS"
        // Locations only ever go to the KAMBUS server: the page passes the bus id, never a URL.
        const val API_BASE = "https://kambus-backend.onrender.com"
        const val EXTRA_BUS_ID = "bus_id"
        private const val CHANNEL_ID = "kambus_trip_tracking"
        private const val NOTIFICATION_ID = 4101
        private const val MIN_SEND_INTERVAL_MS = 10_000L
        private const val MIN_UPDATE_INTERVAL_MS = 8_000L
        private const val MIN_UPDATE_DISTANCE_M = 0f

        /** Set by MainActivity in onStart/onStop; false when no screen is showing. */
        @Volatile
        var appVisible: Boolean = false

        @Volatile
        var isRunning: Boolean = false
            private set

        fun hasLocationPermission(context: Context): Boolean =
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED

        fun start(context: Context, busId: Int) {
            val intent = Intent(context, TripLocationService::class.java).putExtra(EXTRA_BUS_ID, busId)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, TripLocationService::class.java))
        }
    }

    private val executor = Executors.newSingleThreadExecutor()
    private var locationManager: LocationManager? = null
    private var busId: Int = 0
    @Volatile private var lastSentAt = 0L
    @Volatile private var sendInFlight = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val requestedBus = intent?.getIntExtra(EXTRA_BUS_ID, 0) ?: 0
        if (requestedBus > 0) busId = requestedBus

        if (busId <= 0 || !hasLocationPermission(this)) {
            stopSelf()
            return START_NOT_STICKY
        }

        try {
            startInForeground()
        } catch (e: Exception) {
            // Android 14+ refuses a location service started while the app is in the background.
            Log.w(TAG, "Could not start trip tracking in the foreground", e)
            stopSelf()
            return START_NOT_STICKY
        }
        startLocationUpdates()
        isRunning = true
        // Not restarted by Android on its own: the driver page starts it again when opened.
        return START_NOT_STICKY
    }

    private fun startInForeground() {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Trip tracking", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shown while your bus location is being shared"
                    setShowBadge(false)
                }
            )
        }
        val openApp = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_bus)
            .setContentTitle("Trip active")
            .setContentText("Sharing your bus location with students. Open KAMBUS to end the trip.")
            .setContentIntent(openApp)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    @Suppress("MissingPermission")
    private fun startLocationUpdates() {
        if (locationManager != null) return
        val lm = getSystemService(Context.LOCATION_SERVICE) as LocationManager
        locationManager = lm
        try {
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                lm.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER, MIN_UPDATE_INTERVAL_MS, MIN_UPDATE_DISTANCE_M, this, Looper.getMainLooper()
                )
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(
                    LocationManager.NETWORK_PROVIDER, MIN_UPDATE_INTERVAL_MS, MIN_UPDATE_DISTANCE_M, this, Looper.getMainLooper()
                )
            }
        } catch (e: SecurityException) {
            Log.w(TAG, "Location permission revoked", e)
            stopSelf()
        }
    }

    override fun onLocationChanged(location: Location) {
        if (appVisible) return  // the page is sending
        // Prefer GPS; ignore coarse network fixes worse than 100 m.
        if (location.provider == LocationManager.NETWORK_PROVIDER && location.accuracy > 100f) return
        val now = System.currentTimeMillis()
        if (sendInFlight || now - lastSentAt < MIN_SEND_INTERVAL_MS) return
        sendInFlight = true
        val speedKmh: Int? = if (location.hasSpeed()) (location.speed * 3.6f).roundToInt() else null
        val lat = location.latitude
        val lng = location.longitude
        executor.execute {
            try {
                when (val code = postLocation(lat, lng, speedKmh)) {
                    in 200..299 -> lastSentAt = System.currentTimeMillis()
                    // 401 signed out, 403 bus given to another driver, 409 trip already ended.
                    401, 403, 409 -> {
                        Log.i(TAG, "Server refused location ($code); stopping trip tracking")
                        stopSelf()
                    }
                    else -> Log.w(TAG, "Location send failed: HTTP $code")
                }
            } catch (e: Exception) {
                Log.w(TAG, "Location send failed: ${e.message}")
            } finally {
                sendInFlight = false
            }
        }
    }

    private fun postLocation(lat: Double, lng: Double, speedKmh: Int?): Int {
        val token = SecureSessionManager(applicationContext).getToken() ?: return 401
        val body = JSONObject().apply {
            put("latitude", lat)
            put("longitude", lng)
            put("speed", speedKmh ?: JSONObject.NULL)
        }.toString()
        val conn = URL("$API_BASE/buses/$busId/location").openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 10_000
            conn.readTimeout = 15_000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            (if (code < 400) conn.inputStream else conn.errorStream)?.close()
            code
        } finally {
            conn.disconnect()
        }
    }

    // Needed on API < 29, where these are abstract.
    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}

    override fun onDestroy() {
        isRunning = false
        try { locationManager?.removeUpdates(this) } catch (_: Exception) {}
        locationManager = null
        executor.shutdown()
        super.onDestroy()
    }
}
