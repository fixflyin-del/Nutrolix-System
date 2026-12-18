package com.example.service

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import com.example.AdminActivity
import com.example.R
import com.example.data.FirestoreService
import com.example.model.Order
import com.example.model.OrderStatus
import com.example.receiver.AdminOrderWatchdogReceiver
import com.example.util.OrderAlarmPlayer
import com.example.util.OrderNotificationHelper
import com.google.firebase.FirebaseApp
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Query
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

private const val TAG = "AdminOrderService"
private const val FOREGROUND_NOTIFICATION_ID = 9076
private const val PREFS_NAME = "nutrolix_admin_service_prefs"
private const val KEY_KNOWN_IDS = "known_order_ids_v2"
private const val KEY_SILENCED_IDS = "silenced_order_ids_v2"
private const val KEY_LAST_SILENCED_AT = "last_remote_silenced_at_v2"
private const val KEY_SEEDED = "initial_seed_done_v2"
private const val WATCHDOG_INTERVAL_MS = 60_000L
private const val POLL_INTERVAL_MS = 20_000L
private const val RINGING_SILENCE_POLL_MS = 1_500L
private const val RECENT_ORDER_WINDOW_MS = 6L * 60L * 60L * 1000L // 6 hours

class AdminOrderBackgroundService : Service() {

  private var firestoreService: FirestoreService? = null
  private var defaultFirestoreListener: ListenerRegistration? = null
  private var namedFirestoreListener: ListenerRegistration? = null
  private var silenceFirestoreListener: ListenerRegistration? = null
  private var cpuWakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  private val serviceScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

  @Volatile
  private var firebaseSdkUnavailable = false

  companion object {
    const val ACTION_STOP_ALARM = "com.example.nutrolix.ACTION_STOP_ALARM"
    const val ACTION_WATCHDOG_POLL = "com.example.nutrolix.ACTION_WATCHDOG_POLL"
    private const val WATCHDOG_REQ_CODE = 44109

    private const val LIVE_POLL_URL = "https://nutrolix.in/api/admin/live-orders-poll"
    private const val FALLBACK_ORDERS_URL = "https://nutrolix.in/api/nutrition-orders"
    private const val SILENCE_STATUS_URL = "https://nutrolix.in/api/admin/ring-silence-status"

    private val stateLock = Any()
    private val knownOrderIds = mutableSetOf<String>()
    private val silencedOrderIds = mutableSetOf<String>()
    @Volatile
    private var lastRemoteSilencedAtMs = 0L
    @Volatile
    private var prefsLoaded = false
    @Volatile
    private var hasCompletedBaselineSeed = false
    @Volatile
    private var firstSeenAtMs = 0L
    @Volatile
    private var isDirectPollInFlight = false
    private var nextPollAt = 0L
    private var failedPolls = 0
    private var nextFullFallback = 0L
    @Volatile private var lastNamedSnapshot = 0L
    @Volatile
    private var isSilencePollInFlight = false

    fun getLastRemoteSilencedAtMs(context: Context): Long {
      synchronized(stateLock) {
        ensureStateLoadedLocked(context.applicationContext)
        return lastRemoteSilencedAtMs
      }
    }

    fun getRecentSilencedOrderIds(context: Context): List<String> {
      synchronized(stateLock) {
        ensureStateLoadedLocked(context.applicationContext)
        return silencedOrderIds.toList().takeLast(30)
      }
    }

    fun markOrderSilenced(context: Context, orderId: String?, silencedAtMs: Long = System.currentTimeMillis()) {
      val appCtx = context.applicationContext
      synchronized(stateLock) {
        ensureStateLoadedLocked(appCtx)
        var changed = false
        if (silencedAtMs > lastRemoteSilencedAtMs) {
          lastRemoteSilencedAtMs = silencedAtMs
          changed = true
        }
        val cleanId = orderId?.trim().orEmpty()
        if (cleanId.isNotBlank()) {
          if (silencedOrderIds.add(cleanId)) changed = true
          if (knownOrderIds.add(cleanId)) changed = true
        }
        if (changed) {
          persistStateLocked(appCtx, markSeeded = hasCompletedBaselineSeed)
        }
      }
    }

    fun isOrderSilenced(context: Context, orderId: String?): Boolean {
      val cleanId = orderId?.trim().orEmpty()
      if (cleanId.isBlank()) return false
      synchronized(stateLock) {
        ensureStateLoadedLocked(context.applicationContext)
        return silencedOrderIds.contains(cleanId)
      }
    }

    fun shouldSuppressOrderAlarm(context: Context, orderId: String?, orderTimeMs: Long = 0L): Boolean {
      val cleanId = orderId?.trim().orEmpty()
      synchronized(stateLock) {
        ensureStateLoadedLocked(context.applicationContext)
        if (cleanId.isNotBlank() && silencedOrderIds.contains(cleanId)) {
          return true
        }
        if (orderTimeMs > 0L && lastRemoteSilencedAtMs >= orderTimeMs) {
          return true
        }
        return false
      }
    }

    fun applyRemoteSilenceMetadata(
      context: Context,
      remoteSilencedAt: Long,
      remoteSilencedCsv: String = ""
    ) {
      val appCtx = context.applicationContext
      synchronized(stateLock) {
        ensureStateLoadedLocked(appCtx)
        var changed = false
        if (remoteSilencedCsv.isNotBlank()) {
          remoteSilencedCsv.split(",")
            .map { it.trim() }
            .filter { it.isNotBlank() }
            .forEach { oid ->
              if (silencedOrderIds.add(oid)) changed = true
              if (knownOrderIds.add(oid)) changed = true
            }
        }
        if (remoteSilencedAt > lastRemoteSilencedAtMs) {
          lastRemoteSilencedAtMs = remoteSilencedAt
          changed = true
        }
        if (changed) {
          persistStateLocked(appCtx, markSeeded = hasCompletedBaselineSeed)
        }
      }

      if (OrderAlarmPlayer.isRinging() && OrderAlarmPlayer.shouldStopForRemoteSilence(appCtx, remoteSilencedAt)) {
        Log.i(TAG, "🔇 Remote silence detected (at=$remoteSilencedAt) — stopping bell & clearing notifications")
        OrderAlarmPlayer.stopOrderAlarm(appCtx, notifyUi = true)
        OrderNotificationHelper.cancelAllAdminOrderNotifications(appCtx)
        val activeId = OrderAlarmPlayer.getCurrentOrderId()
        if (activeId.isNotBlank()) {
          OrderNotificationHelper.cancelAdminOrderNotification(appCtx, activeId)
        }
      }
    }

    fun start(context: Context) {
      try {
        val intent = Intent(context, AdminOrderBackgroundService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (e: Throwable) {
        Log.w(TAG, "Failed starting AdminOrderBackgroundService: ${e.message}")
      }
    }

    fun stop(context: Context) {
      try {
        cancelWatchdogAlarm(context)
        val intent = Intent(context, AdminOrderBackgroundService::class.java)
        context.stopService(intent)
      } catch (_: Exception) {}
    }

    fun scheduleWatchdogAlarm(context: Context, delayMs: Long = WATCHDOG_INTERVAL_MS) {
      try {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val intent = Intent(appCtx, AdminOrderWatchdogReceiver::class.java).apply {
          action = ACTION_WATCHDOG_POLL
        }
        val pi = PendingIntent.getBroadcast(
          appCtx,
          WATCHDOG_REQ_CODE,
          intent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val triggerAt = SystemClock.elapsedRealtime() + delayMs
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms()) {
              am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            } else {
              am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            }
          } catch (_: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
          }
        } else {
          am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        }
      } catch (e: Exception) {
        Log.w(TAG, "Watchdog alarm schedule notice: ${e.message}")
      }
    }

    private fun cancelWatchdogAlarm(context: Context) {
      try {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val intent = Intent(appCtx, AdminOrderWatchdogReceiver::class.java).apply {
          action = ACTION_WATCHDOG_POLL
        }
        val pi = PendingIntent.getBroadcast(
          appCtx,
          WATCHDOG_REQ_CODE,
          intent,
          PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
        )
        if (pi != null) am.cancel(pi)
      } catch (_: Exception) {}
    }

    private fun ensureStateLoadedLocked(context: Context) {
      if (prefsLoaded) return
      try {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = prefs.getStringSet(KEY_KNOWN_IDS, emptySet()) ?: emptySet()
        knownOrderIds.addAll(saved)
        val savedSilenced = prefs.getStringSet(KEY_SILENCED_IDS, emptySet()) ?: emptySet()
        silencedOrderIds.addAll(savedSilenced)
        val savedSilencedAt = prefs.getLong(KEY_LAST_SILENCED_AT, 0L)
        if (savedSilencedAt > lastRemoteSilencedAtMs) {
          lastRemoteSilencedAtMs = savedSilencedAt
        }
        hasCompletedBaselineSeed = prefs.getBoolean(KEY_SEEDED, false)
        if (firstSeenAtMs == 0L) firstSeenAtMs = System.currentTimeMillis()
        prefsLoaded = true
      } catch (_: Exception) {}
    }

    private fun persistStateLocked(context: Context, markSeeded: Boolean) {
      try {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val knownList = knownOrderIds.toList()
        val trimmedKnown = if (knownList.size > 500) knownList.takeLast(500).toSet() else knownList.toSet()
        val silencedList = silencedOrderIds.toList()
        val trimmedSilenced = if (silencedList.size > 120) silencedList.takeLast(120).toSet() else silencedList.toSet()
        prefs.edit()
          .putStringSet(KEY_KNOWN_IDS, trimmedKnown)
          .putStringSet(KEY_SILENCED_IDS, trimmedSilenced)
          .putLong(KEY_LAST_SILENCED_AT, lastRemoteSilencedAtMs)
          .putBoolean(KEY_SEEDED, markSeeded)
          .apply()
      } catch (_: Exception) {}
    }

    internal fun mapOrderStatus(rawStatus: String?): OrderStatus {
      val s = (rawStatus ?: "").trim().lowercase()
      return when {
        s.isEmpty() || s == "placed" || s.contains("order placed") || s == "new" || s == "pending" -> OrderStatus.PLACED
        s.contains("accepted") || s.contains("confirmed") -> OrderStatus.CONFIRMED
        s.contains("prepar") -> OrderStatus.PREPARING
        s.contains("ready") || s.contains("packed") -> OrderStatus.READY
        s.contains("out_for_delivery") || s.contains("out for delivery") || s.contains("dispatch") || s.contains("transit") -> OrderStatus.OUT_FOR_DELIVERY
        s.contains("deliver") -> OrderStatus.DELIVERED
        s.contains("cancel") || s.contains("reject") || s.contains("fail") -> OrderStatus.CANCELLED
        else -> OrderStatus.CONFIRMED
      }
    }

    internal fun normalizeTimestampMs(rawTs: Long, createdAtIso: String? = null): Long {
      if (rawTs > 0L) {
        return if (rawTs < 1_000_000_000_000L) rawTs * 1000L else rawTs
      }
      if (!createdAtIso.isNullOrBlank()) {
        val patterns = listOf(
          "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
          "yyyy-MM-dd'T'HH:mm:ss'Z'",
          "yyyy-MM-dd'T'HH:mm:ss"
        )
        for (p in patterns) {
          try {
            val sdf = SimpleDateFormat(p, Locale.US).apply {
              timeZone = TimeZone.getTimeZone("UTC")
            }
            val parsed = sdf.parse(createdAtIso.trim())?.time ?: 0L
            if (parsed > 0L) return parsed
          } catch (_: Exception) {}
        }
      }
      return System.currentTimeMillis()
    }

    fun pollRemoteOrdersDirect(context: Context, sourceName: String = "http_poll") {
      synchronized(stateLock) {
        if (isDirectPollInFlight || SystemClock.elapsedRealtime() < nextPollAt) return
        isDirectPollInFlight = true
      }
      var success = false
      val appCtx = context.applicationContext
      try {
        // 1. Primary ultra-fast compact endpoint
        val primaryOrders = fetchOrdersFromEndpoint(appCtx, LIVE_POLL_URL)
        if (primaryOrders != null) {
          success = true
          processIncomingOrders(appCtx, primaryOrders, sourceName = "$sourceName:live_poll")
          return
        }

        // Avoid repeated full-history scans when the hosting service is unavailable.
        if (SystemClock.elapsedRealtime() < nextFullFallback) return
        nextFullFallback = SystemClock.elapsedRealtime() + 300_000L
        val fallbackOrders = fetchOrdersFromEndpoint(appCtx, FALLBACK_ORDERS_URL)
        if (fallbackOrders != null) {
          success = true
          processIncomingOrders(appCtx, fallbackOrders, sourceName = "$sourceName:fallback_orders")
        }
      } catch (e: Exception) {
        Log.w(TAG, "Direct poll error ($sourceName): ${e.message}")
      } finally {
        synchronized(stateLock) {
          val now = SystemClock.elapsedRealtime()
          val live = lastNamedSnapshot > 0L && now - lastNamedSnapshot < 300_000L
          failedPolls = if (success) 0 else minOf(4, failedPolls + 1)
          val gap = when {
            !success -> POLL_INTERVAL_MS * (1L shl failedPolls)
            live -> 60_000L
            else -> POLL_INTERVAL_MS
          }
          nextPollAt = now + gap - 1_000L
          isDirectPollInFlight = false
        }
      }
    }

    fun pollRemoteSilenceStatusNow(context: Context) {
      if (isSilencePollInFlight) return
      isSilencePollInFlight = true
      val appCtx = context.applicationContext
      var conn: HttpURLConnection? = null
      try {
        val url = URL("${SILENCE_STATUS_URL}?_t=${System.currentTimeMillis()}")
        conn = (url.openConnection() as HttpURLConnection).apply {
          connectTimeout = 5_000
          readTimeout = 5_000
          useCaches = false
          setRequestProperty("Accept", "application/json")
          setRequestProperty("Cache-Control", "no-cache, no-store")
        }
        if (conn.responseCode == 200) {
          val text = conn.inputStream.bufferedReader().use { it.readText() }
          val root = JSONObject(text)
          val remoteTs = root.optLong("lastSilencedAt", 0L)
          val arr = root.optJSONArray("silencedOrderIds")
          val csv = buildString {
            if (arr != null) {
              for (i in 0 until arr.length()) {
                val oid = arr.optString(i, "").trim()
                if (oid.isNotBlank()) {
                  if (isNotEmpty()) append(",")
                  append(oid)
                }
              }
            }
          }
          applyRemoteSilenceMetadata(appCtx, remoteTs, csv)
        }
      } catch (_: Exception) {
      } finally {
        isSilencePollInFlight = false
        try { conn?.disconnect() } catch (_: Exception) {}
      }
    }

    private fun fetchOrdersFromEndpoint(appCtx: Context, endpoint: String): List<Order>? {
      var conn: HttpURLConnection? = null
      return try {
        val sep = if (endpoint.contains("?")) "&" else "?"
        val url = URL("${endpoint}${sep}_t=${System.currentTimeMillis()}")
        conn = (url.openConnection() as HttpURLConnection).apply {
          connectTimeout = 12_000
          readTimeout = 15_000
          useCaches = false
          setRequestProperty("Accept", "application/json")
          setRequestProperty("Cache-Control", "no-cache, no-store")
        }
        if (conn.responseCode != 200) return null

        // Cross-device silence backup via lightweight response headers (checked even when feed cache is warm)
        val remoteSilencedAt = conn.getHeaderField("X-Nutrolix-Silenced-At")?.toLongOrNull() ?: 0L
        val remoteSilencedCsv = conn.getHeaderField("X-Nutrolix-Silenced-Orders").orEmpty()
        if (remoteSilencedAt > 0L || remoteSilencedCsv.isNotBlank()) {
          applyRemoteSilenceMetadata(appCtx, remoteSilencedAt, remoteSilencedCsv)
        }

        val text = conn.inputStream.bufferedReader().use { it.readText() }
        val trimmed = text.trim()
        val array: JSONArray = when {
          trimmed.startsWith("[") -> JSONArray(trimmed)
          trimmed.startsWith("{") -> {
            val root = JSONObject(trimmed)
            root.optJSONArray("orders") ?: JSONArray()
          }
          else -> return null
        }

        val orders = mutableListOf<Order>()
        for (i in 0 until array.length()) {
          val obj = array.optJSONObject(i) ?: continue
          val id = obj.optString("id").ifBlank { obj.optString("orderId") }
          if (id.isBlank()) continue
          val status = mapOrderStatus(obj.optString("status", "Order Placed"))
          val cust = obj.optJSONObject("customer")
          val custName = obj.optString("customerName")
            .ifBlank { cust?.optString("name") ?: "Customer" }
          val custPhone = obj.optString("customerPhone")
            .ifBlank { cust?.optString("phone") ?: "" }
          val total = obj.optDouble("grandTotal", obj.optDouble("total", 0.0))
          val rawTs = obj.optLong("orderTimeMillis", 0L).let {
            if (it > 0L) it else obj.optLong("confirmedAt", 0L)
          }.let {
            if (it > 0L) it else obj.optLong("timestamp", 0L)
          }
          val timeMs = normalizeTimestampMs(rawTs, obj.optString("createdAt", ""))

          orders.add(
            Order(
              id = id,
              orderNumber = obj.optString("orderNumber").ifBlank { id },
              customerPhone = custPhone,
              customerName = custName,
              items = emptyList(),
              subtotal = total,
              discount = 0.0,
              deliveryFee = 0.0,
              tax = 0.0,
              tip = 0.0,
              total = total,
              status = status,
              paymentMethod = obj.optString("paymentMethod", "Online"),
              paymentStatus = "PAID",
              orderTimeMillis = timeMs,
              deliveryAddress = obj.optString("deliveryAddress", "")
            )
          )
        }
        orders
      } catch (e: Exception) {
        Log.w(TAG, "Fetch $endpoint failed: ${e.message}")
        null
      } finally {
        try { conn?.disconnect() } catch (_: Exception) {}
      }
    }

    fun processIncomingOrders(context: Context, orders: List<Order>, sourceName: String) {
      val appCtx = context.applicationContext
      val now = System.currentTimeMillis()
      val freshlyTriggered = mutableListOf<Order>()

      synchronized(stateLock) {
        ensureStateLoadedLocked(appCtx)

        if (!hasCompletedBaselineSeed) {
          orders.forEach { if (it.id.isNotBlank()) knownOrderIds.add(it.id) }
          // Complete baseline seed right away once we have successfully fetched orders (or after 3s)
          if (orders.isNotEmpty() || (now - firstSeenAtMs >= 3_000L)) {
            hasCompletedBaselineSeed = true
            persistStateLocked(appCtx, markSeeded = true)
            Log.d(TAG, "Baseline seed finalized from $sourceName (${knownOrderIds.size} orders tracked)")
          } else {
            persistStateLocked(appCtx, markSeeded = false)
          }
          return
        }

        var addedAny = false
        orders.forEach { order ->
          if (order.id.isBlank()) return@forEach
          val alreadyKnown = knownOrderIds.contains(order.id) || silencedOrderIds.contains(order.id)
          if (!alreadyKnown) {
            knownOrderIds.add(order.id)
            addedAny = true

            val isActiveNewOrder = (order.status == OrderStatus.PLACED || order.status == OrderStatus.CONFIRMED)
            val isRecent = (order.orderTimeMillis <= 0L) || (now - order.orderTimeMillis < RECENT_ORDER_WINDOW_MS)
            val alreadySilencedByTimestamp = (order.orderTimeMillis > 0L && lastRemoteSilencedAtMs >= order.orderTimeMillis)
            if (isActiveNewOrder && isRecent && !alreadySilencedByTimestamp) {
              freshlyTriggered.add(order)
            }
          }
        }

        if (addedAny) {
          persistStateLocked(appCtx, markSeeded = true)
        }
      }

      if (freshlyTriggered.isNotEmpty()) {
        val newest = freshlyTriggered.first()
        if (!shouldSuppressOrderAlarm(appCtx, newest.id, newest.orderTimeMillis)) {
          Log.i(TAG, "🚨 NEW LIVE ORDER DETECTED ($sourceName): #${newest.id} - Triggering Lockscreen Order Alert")

          // 1. Play single clean Order Notification Chime & wake screen
          OrderAlarmPlayer.playOrderAlarm(appCtx, newest.id, newest.orderTimeMillis)

          // 2. Post visual-only full-screen lockscreen notification (no duplicate sound)
          freshlyTriggered.forEach { newOrder ->
            if (!shouldSuppressOrderAlarm(appCtx, newOrder.id, newOrder.orderTimeMillis)) {
              OrderNotificationHelper.sendAdminNewOrderNotification(appCtx, newOrder)
            }
          }
        }
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    synchronized(stateLock) {
      ensureStateLoadedLocked(this)
    }

    OrderNotificationHelper.initChannel(this)
    createForegroundChannel()

    val notification = buildForegroundNotification()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(
        FOREGROUND_NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
      )
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        FOREGROUND_NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
      )
    } else {
      startForeground(FOREGROUND_NOTIFICATION_ID, notification)
    }

    acquireBackgroundLocks()

    firestoreService = FirestoreService(this)
    startListeningToOrders()
    startBackupPollingLoop()
    startRingingSilenceWatchLoop()
    scheduleWatchdogAlarm(this, WATCHDOG_INTERVAL_MS)
    Log.d(TAG, "AdminOrderBackgroundService started in FOREGROUND (specialUse) - 24/7 monitoring active")
  }

  private fun acquireBackgroundLocks() {
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      cpuWakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nutrolix:OrderListenerCpuLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (e: Exception) {
      Log.w(TAG, "CPU WakeLock notice: ${e.message}")
    }

    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        @Suppress("DEPRECATION")
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiLock = wm?.createWifiLock(mode, "Nutrolix:OrderListenerWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (e: Exception) {
      Log.w(TAG, "WifiLock notice: ${e.message}")
    }
  }

  private fun createForegroundChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        "nutrolix_admin_service_channel",
        "Nutrolix Terminal Background Monitor",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Keeps Nutrolix live order listener running 24/7 even when screen is locked"
        setShowBadge(false)
      }
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.createNotificationChannel(channel)
    }
  }

  private fun buildForegroundNotification(): Notification {
    val openIntent = Intent(this, AdminActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pendingIntent = PendingIntent.getActivity(
      this, 0, openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    return NotificationCompat.Builder(this, "nutrolix_admin_service_channel")
      .setSmallIcon(R.drawable.nutrolix_app_icon)
      .setContentTitle("Nutrolix Kitchen Live Terminal")
      .setContentText("Listening 24/7 for new orders • Lockscreen alerts active")
      .setContentIntent(pendingIntent)
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .build()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP_ALARM -> {
        val orderId = intent.getStringExtra("order_id").orEmpty().ifBlank { OrderAlarmPlayer.getCurrentOrderId() }
        OrderAlarmPlayer.stopOrderAlarm(applicationContext)
        OrderNotificationHelper.cancelAllAdminOrderNotifications(applicationContext)
        if (orderId.isNotBlank()) {
          OrderNotificationHelper.cancelAdminOrderNotification(applicationContext, orderId)
        }
        OrderAlarmPlayer.broadcastSilenceToAllAdminDevices(applicationContext, orderId, "notification_silence_action")
        return START_STICKY
      }
      ACTION_WATCHDOG_POLL -> {
        scheduleWatchdogAlarm(this, WATCHDOG_INTERVAL_MS)
        ensureFirestoreListeners()
        serviceScope.launch { pollRemoteOrdersDirect(applicationContext, sourceName = "service_watchdog") }
      }
    }
    return START_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun ensureFirestoreListeners() {
    if (firebaseSdkUnavailable) return
    if (defaultFirestoreListener == null || namedFirestoreListener == null) {
      startListeningToOrders()
    }
  }

  private fun isDefaultFirebaseAppReady(): Boolean {
    return try {
      if (FirebaseApp.getApps(this).isNotEmpty()) {
        true
      } else {
        FirebaseApp.initializeApp(this) != null && FirebaseApp.getApps(this).isNotEmpty()
      }
    } catch (_: Throwable) {
      false
    }
  }

  private fun startListeningToOrders() {
    if (firebaseSdkUnavailable) return
    if (!isDefaultFirebaseAppReady()) {
      firebaseSdkUnavailable = true
      Log.i(TAG, "Default FirebaseApp not configured in this build; using direct HTTP & Watchdog polling")
      return
    }

    if (defaultFirestoreListener == null) {
      try {
        val defaultDb = FirebaseFirestore.getInstance()
        defaultFirestoreListener = defaultDb.collection("orders")
          .orderBy("timestamp", Query.Direction.DESCENDING)
          .limit(20)
          .addSnapshotListener { snapshot, error ->
          if (error != null) {
            val msg = error.message ?: ""
            Log.w(TAG, "Default Firestore listen notice: $msg")
            if (msg.contains("NOT_FOUND", ignoreCase = true) || msg.contains("does not exist", ignoreCase = true)) {
              try { defaultFirestoreListener?.remove() } catch (_: Exception) {}
              defaultFirestoreListener = null
            }
            return@addSnapshotListener
          }
          if (snapshot == null) return@addSnapshotListener
          val orders = snapshot.documents.mapNotNull { parseFirestoreDoc(it) }
          processIncomingOrders(applicationContext, orders, sourceName = "default_firestore")
        }
      } catch (e: Exception) {
        Log.w(TAG, "Default Firestore listener unavailable: ${e.message}")
      }
    }

    if (namedFirestoreListener == null) {
      try {
        val namedDb = firestoreService?.db
        if (namedDb != null) {
          namedFirestoreListener = namedDb.collection("orders")
            .orderBy("timestamp", Query.Direction.DESCENDING)
            .limit(20)
            .addSnapshotListener { snapshot, error ->
            if (error != null) {
                  lastNamedSnapshot = 0L
                  Log.w(TAG, "Named Firestore listen notice: ${error.message}")
              return@addSnapshotListener
            }
            if (snapshot == null) return@addSnapshotListener
            val orders = snapshot.documents.mapNotNull { parseFirestoreDoc(it) }
                if (!snapshot.metadata.isFromCache) lastNamedSnapshot = SystemClock.elapsedRealtime()
                processIncomingOrders(applicationContext, orders, sourceName = "named_firestore")
          }
        }
      } catch (e: Exception) {
        Log.w(TAG, "Named Firestore listener unavailable: ${e.message}")
      }
    }

    if (silenceFirestoreListener == null) {
      try {
        val defaultDb = FirebaseFirestore.getInstance()
        silenceFirestoreListener = defaultDb.collection("catalogStore").document("admin_ring_silence")
          .addSnapshotListener { snapshot, _ ->
            if (snapshot == null || !snapshot.exists()) return@addSnapshotListener
            val ts = (snapshot.get("lastSilencedAt") as? Number)?.toLong() ?: 0L
            val jsonStr = snapshot.getString("silencedOrderIdsJson").orEmpty()
            val csv = try {
              if (jsonStr.isNotBlank()) {
                val arr = JSONArray(jsonStr)
                (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { s -> s.isNotBlank() } }.joinToString(",")
              } else {
                snapshot.getString("lastSilencedOrderId").orEmpty()
              }
            } catch (_: Exception) {
              snapshot.getString("lastSilencedOrderId").orEmpty()
            }
            if (ts > 0L || csv.isNotBlank()) {
              applyRemoteSilenceMetadata(applicationContext, ts, csv)
            }
          }
      } catch (_: Exception) {}
    }
  }

  private fun parseFirestoreDoc(doc: DocumentSnapshot): Order? {
    return try {
      val orderId = doc.getString("orderId")?.takeIf { it.isNotBlank() }
        ?: doc.getString("id")?.takeIf { it.isNotBlank() }
        ?: doc.id
      val status = mapOrderStatus(doc.getString("status"))
      val orderNumber = doc.getString("orderNumber")?.takeIf { it.isNotBlank() } ?: orderId

      val customerMap = doc.get("customer") as? Map<*, *>
      val custName = doc.getString("customerName")?.takeIf { it.isNotBlank() }
        ?: customerMap?.get("name")?.toString()?.takeIf { it.isNotBlank() }
        ?: "Customer"
      val custPhone = doc.getString("customerPhone")?.takeIf { it.isNotBlank() }
        ?: customerMap?.get("phone")?.toString()?.takeIf { it.isNotBlank() }
        ?: ""

      val total = (doc.get("grandTotal") as? Number)?.toDouble()
        ?: (doc.get("total") as? Number)?.toDouble()
        ?: 0.0
      val rawTs = (doc.get("orderTimeMillis") as? Number)?.toLong()
        ?: (doc.get("confirmedAt") as? Number)?.toLong()
        ?: (doc.get("timestamp") as? Number)?.toLong()
        ?: 0L
      val orderTime = normalizeTimestampMs(rawTs, doc.getString("createdAt"))
      val paymentMethod = doc.getString("paymentMethod") ?: "Online"

      val rawAddr = doc.get("deliveryAddress")
      val address = when (rawAddr) {
        is String -> rawAddr
        is Map<*, *> -> listOfNotNull(
          rawAddr["address1"]?.toString(),
          rawAddr["city"]?.toString(),
          rawAddr["pincode"]?.toString()
        ).filter { it.isNotBlank() }.joinToString(", ")
        else -> ""
      }

      Order(
        id = orderId,
        orderNumber = orderNumber,
        customerPhone = custPhone,
        customerName = custName,
        items = emptyList(),
        subtotal = total,
        discount = 0.0,
        deliveryFee = 0.0,
        tax = 0.0,
        tip = 0.0,
        total = total,
        status = status,
        paymentMethod = paymentMethod,
        paymentStatus = "PAID",
        orderTimeMillis = orderTime,
        deliveryAddress = address
      )
    } catch (_: Exception) {
      null
    }
  }

  private fun startBackupPollingLoop() {
    serviceScope.launch {
      pollRemoteOrdersDirect(applicationContext, sourceName = "service_boot")
      while (isActive) {
        delay(POLL_INTERVAL_MS)
        pollRemoteOrdersDirect(applicationContext, sourceName = "service_loop")
      }
    }
  }

  /**
   * Near-instant (1.5s) cross-device silence watcher.
   * Performs ZERO network calls when idle; polls `/api/admin/ring-silence-status`
   * only while this device's order alarm is actively ringing so silencing on Device A
   * stops Device B within ~1.5 seconds even without FCM/Google Play Services.
   */
  private fun startRingingSilenceWatchLoop() {
    serviceScope.launch {
      while (isActive) {
        delay(RINGING_SILENCE_POLL_MS)
        if (OrderAlarmPlayer.isRinging()) {
          pollRemoteSilenceStatusNow(applicationContext)
        }
      }
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    super.onTaskRemoved(rootIntent)
    scheduleWatchdogAlarm(applicationContext, 1500L)
  }

  override fun onDestroy() {
    defaultFirestoreListener?.remove()
    defaultFirestoreListener = null
    namedFirestoreListener?.remove()
    namedFirestoreListener = null
    silenceFirestoreListener?.remove()
    silenceFirestoreListener = null
    serviceScope.cancel()
    try {
      if (cpuWakeLock?.isHeld == true) cpuWakeLock?.release()
    } catch (_: Exception) {}
    try {
      if (wifiLock?.isHeld == true) wifiLock?.release()
    } catch (_: Exception) {}
    // Keep watchdog alive even if service is destroyed by OEM memory killer
    scheduleWatchdogAlarm(applicationContext, WATCHDOG_INTERVAL_MS)
    super.onDestroy()
  }
}
