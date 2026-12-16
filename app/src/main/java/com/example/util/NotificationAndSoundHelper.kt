package com.example.util

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.example.AdminActivity
import com.example.MainActivity
import com.example.R
import com.example.receiver.AdminSilenceReceiver
import com.example.service.AdminOrderBackgroundService
import kotlinx.coroutines.*

object OrderNotificationHelper {
  private const val CHANNEL_ID = "nutrolix_orders_channel_v3"
  private const val CHANNEL_NAME = "Nutrolix Order Notifications"
  // Bumped channel ID (v4) so Android discards older cached channels cleanly.
  // Sound is set to null on this visual channel so OrderAlarmPlayer alone plays the single custom order chime.
  private const val ADMIN_CHANNEL_ID = "nutrolix_admin_orders_channel_v4"
  private const val ADMIN_CHANNEL_NAME = "Nutrolix Admin Order Alerts"

  // Prevent duplicate notifications for the same order in the current process
  private val notifiedAdminOrderIds = java.util.Collections.synchronizedSet(mutableSetOf<String>())
  private val activeAdminNotifIds = java.util.Collections.synchronizedSet(mutableSetOf<Int>())

  fun initChannel(context: Context) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      val notifSoundUri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION)
      val notifAudioAttrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

      val customerChannel = NotificationChannel(
        CHANNEL_ID,
        CHANNEL_NAME,
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Order status and confirmation notifications"
        enableVibration(true)
        vibrationPattern = longArrayOf(0, 250, 150, 250)
        enableLights(true)
        lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        setSound(notifSoundUri, notifAudioAttrs)
      }

      // Legacy manifest fallback channel ID kept in sync so OS-rendered background FCM payloads always ring audibly
      val legacyCustomerChannel = NotificationChannel(
        "nutrolix_orders_channel",
        CHANNEL_NAME,
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Order status and confirmation notifications"
        enableVibration(true)
        vibrationPattern = longArrayOf(0, 250, 150, 250)
        enableLights(true)
        lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        setSound(notifSoundUri, notifAudioAttrs)
      }

      // Visual-only high-priority lockscreen channel (no system ringtone audio;
      // OrderAlarmPlayer plays our custom order chime exclusively to prevent double-ringing)
      val adminChannel = NotificationChannel(
        ADMIN_CHANNEL_ID,
        ADMIN_CHANNEL_NAME,
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Instant lockscreen visual alerts for new customer orders"
        enableVibration(true)
        vibrationPattern = longArrayOf(0, 600, 250, 600, 250, 600)
        setSound(null, null)
        lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        setBypassDnd(true)
        enableLights(true)
      }
      notificationManager?.createNotificationChannel(customerChannel)
      notificationManager?.createNotificationChannel(legacyCustomerChannel)
      notificationManager?.createNotificationChannel(adminChannel)
    }
  }

  fun sendOrderConfirmationNotification(context: Context, orderId: String) {
    initChannel(context)
    val intent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra("navigate_to", "orders")
    }
    val pendingIntent = PendingIntent.getActivity(
      context,
      orderId.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val soundUri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION)
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.nutrolix_app_icon)
      .setContentTitle("Nutrolix Order Confirmed")
      .setContentText("Your order has been received and sent to the kitchen!")
      .setStyle(
        NotificationCompat.BigTextStyle()
          .bigText("Your order has been placed successfully!\nOrder ID: $orderId • Preparing fresh in our kitchen.")
      )
      .setContentIntent(pendingIntent)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setSound(soundUri)
      .setSilent(false)
      .setAutoCancel(true)
      .setDefaults(NotificationCompat.DEFAULT_ALL)

    try {
      NotificationManagerCompat.from(context).notify(orderId.hashCode(), builder.build())
    } catch (_: SecurityException) {
      // Handled gracefully if notifications are disabled
    }
  }

  fun sendOrderStatusNotification(context: Context, order: com.example.model.Order, newStatus: com.example.model.OrderStatus) {
    initChannel(context)

    val (title, body) = when (newStatus) {
      com.example.model.OrderStatus.PREPARING, com.example.model.OrderStatus.CONFIRMED -> {
        "🍳 Order Accepted & Preparing!" to "Aapka order #${order.orderNumber} accept kar liya gaya hai aur kitchen me prepare ho raha hai."
      }
      com.example.model.OrderStatus.READY -> {
        "📦 Order Ready for Dispatch!" to "Aapka order #${order.orderNumber} ready ho gaya hai aur delivery partner dispatch ke liye waiting hai."
      }
      com.example.model.OrderStatus.OUT_FOR_DELIVERY -> {
        "🚀 Out for Delivery!" to "Aapka order #${order.orderNumber} dispatch ho chuka hai aur delivery partner aapke doorstep par aa raha hai!"
      }
      com.example.model.OrderStatus.DELIVERED -> {
        "🎉 Order Successfully Delivered!" to "Aapka order #${order.orderNumber} successfully deliver ho gaya hai. Tap karke rate aur review karein ⭐"
      }
      com.example.model.OrderStatus.CANCELLED -> {
        "❌ Order Cancelled" to "Order #${order.orderNumber} cancel ho gaya hai. Refund process kar diya gaya hai."
      }
      else -> return
    }

    val intent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra("navigate_to", if (newStatus == com.example.model.OrderStatus.DELIVERED) "review_dialog" else "orders")
      putExtra("order_id", order.id)
    }
    val pendingIntent = PendingIntent.getActivity(
      context,
      (order.id + newStatus.name).hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val soundUri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION)
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.nutrolix_app_icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(pendingIntent)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setSound(soundUri)
      .setSilent(false)
      .setVibrate(longArrayOf(0, 300, 200, 300))
      .setAutoCancel(true)
      .setDefaults(NotificationCompat.DEFAULT_ALL)

    try {
      NotificationManagerCompat.from(context).notify((order.id + newStatus.name).hashCode(), builder.build())
    } catch (_: SecurityException) {
      // Handled gracefully
    }
  }

  fun sendFcmOrderNotification(
    context: Context,
    title: String,
    body: String,
    orderId: String = "",
    openUrl: String = ""
  ) {
    initChannel(context)
    val intent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra("navigate_to", "orders")
      if (orderId.isNotBlank()) putExtra("order_id", orderId)
      if (openUrl.isNotBlank()) putExtra("open_url", openUrl)
    }
    val notifId = if (orderId.isNotBlank()) ("fcm_" + orderId + "_" + title).hashCode() else ("fcm_" + System.currentTimeMillis()).hashCode()
    val pendingIntent = PendingIntent.getActivity(
      context,
      notifId,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val soundUri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION)
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.nutrolix_app_icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(pendingIntent)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setSound(soundUri)
      .setSilent(false)
      .setVibrate(longArrayOf(0, 300, 150, 300))
      .setAutoCancel(true)
      .setDefaults(NotificationCompat.DEFAULT_LIGHTS or NotificationCompat.DEFAULT_VIBRATE)

    try {
      NotificationManagerCompat.from(context).notify(notifId, builder.build())
    } catch (_: SecurityException) {
      // Handled gracefully
    }
  }

  fun sendAdminNewOrderNotification(context: Context, order: com.example.model.Order) {
    val isTestOrder = order.id.startsWith("TEST_", ignoreCase = true)
    if (!isTestOrder && notifiedAdminOrderIds.contains(order.id)) return
    if (!isTestOrder) notifiedAdminOrderIds.add(order.id)
    initChannel(context)

    val itemsSummary = if (order.items.isNotEmpty()) {
      order.items.joinToString(", ") { "${it.quantity}x ${it.meal.name}" }
    } else {
      "Open Nutrolix Admin to view order items"
    }
    val timeFormatted = java.text.SimpleDateFormat("hh:mm a", java.util.Locale.getDefault())
      .format(java.util.Date(order.orderTimeMillis))

    // User-tapped notification: opens AdminActivity and silences the bell
    val clickIntent = Intent(context, AdminActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
      putExtra("order_id", order.id)
      putExtra("stop_alarm_on_open", true)
    }
    val clickPendingIntent = PendingIntent.getActivity(
      context,
      ("click_" + order.id).hashCode(),
      clickIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    // Full-screen lockscreen wake intent: wakes locked screen WITHOUT silently stopping the bell
    val fullScreenIntent = Intent(context, AdminActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
      putExtra("order_id", order.id)
      putExtra("from_lockscreen_alert", true)
    }
    val fullScreenPendingIntent = PendingIntent.getActivity(
      context,
      ("fs_" + order.id).hashCode(),
      fullScreenIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    // Notification shade "Silence Bell" quick action (reliable BroadcastReceiver + goAsync even in Doze/background)
    val stopAlarmIntent = Intent(context, AdminSilenceReceiver::class.java).apply {
      action = AdminSilenceReceiver.ACTION_SILENCE_BELL
      putExtra("order_id", order.id)
    }
    val stopAlarmPendingIntent = PendingIntent.getBroadcast(
      context,
      ("stop_" + order.id).hashCode(),
      stopAlarmIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val builder = NotificationCompat.Builder(context, ADMIN_CHANNEL_ID)
      .setSmallIcon(R.drawable.nutrolix_app_icon)
      .setContentTitle("🔔 NEW ORDER: ${order.orderNumber} (₹${order.total.toInt()})")
      .setContentText("Customer: ${order.customerName} • $timeFormatted")
      .setStyle(
        NotificationCompat.BigTextStyle()
          .bigText(
            "Order ${order.orderNumber} placed at $timeFormatted\n" +
              "Customer: ${order.customerName} ${if (order.customerPhone.isNotBlank()) "(+91 ${order.customerPhone})" else ""}\n" +
              "Items: $itemsSummary\n" +
              "Total: ₹${order.total.toInt()} (${order.paymentMethod})"
          )
      )
      .setContentIntent(clickPendingIntent)
      .setFullScreenIntent(fullScreenPendingIntent, true)
      .addAction(0, "Silence Bell", stopAlarmPendingIntent)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setSilent(true) // Audio is handled exclusively by OrderAlarmPlayer (no ringtone overlap)
      .setVibrate(longArrayOf(0, 600, 250, 600, 250, 600))
      .setAutoCancel(true)

    try {
      val notifId = ("admin_" + order.id).hashCode()
      activeAdminNotifIds.add(notifId)
      NotificationManagerCompat.from(context).notify(notifId, builder.build())
    } catch (_: SecurityException) {
      // Handled gracefully if permission denied
    }
  }

  fun cancelAdminOrderNotification(context: Context, orderId: String?) {
    if (orderId.isNullOrBlank()) return
    try {
      val notifId = ("admin_" + orderId).hashCode()
      activeAdminNotifIds.remove(notifId)
      NotificationManagerCompat.from(context).cancel(notifId)
    } catch (_: Exception) {}
  }

  fun cancelAllAdminOrderNotifications(context: Context) {
    try {
      val nmCompat = NotificationManagerCompat.from(context)
      val snapshot = synchronized(activeAdminNotifIds) { activeAdminNotifIds.toList() }
      snapshot.forEach { id ->
        try { nmCompat.cancel(id) } catch (_: Exception) {}
      }
      activeAdminNotifIds.clear()

      // Also clear any admin-channel alerts that survived process restart (never touch foreground monitor id=9076)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.activeNotifications?.forEach { sbn ->
          val isAdminAlertChannel = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            sbn.notification?.channelId == ADMIN_CHANNEL_ID
          if (isAdminAlertChannel && sbn.id != 9076) {
            try { nm.cancel(sbn.tag, sbn.id) } catch (_: Exception) {}
          }
        }
      }
    } catch (_: Exception) {}
  }
}

/**
 * Single-Source Global Order Alarm Player for Lock Screen & Background Alerts.
 * Plays ONLY the dedicated custom order bell chime (R.raw.nutrolix_order_alert)
 * on USAGE_ALARM with CPU + Screen WakeLocks — NEVER phone call ringtone (TYPE_RINGTONE)
 * and NEVER two overlapping sounds.
 */
object OrderAlarmPlayer {
  private const val TAG = "OrderAlarmPlayer"
  const val ACTION_ALARM_SILENCED_LOCALLY = "com.example.nutrolix.ACTION_ALARM_SILENCED_LOCALLY"

  private var mediaPlayer: MediaPlayer? = null
  private var screenWakeLock: PowerManager.WakeLock? = null
  private var audioFocusRequest: AudioFocusRequest? = null
  private var ringJob: Job? = null
  private var vibrationJob: Job? = null

  @Volatile
  private var isAlarmActive: Boolean = false
  @Volatile
  private var currentOrderId: String = ""
  @Volatile
  private var currentOrderTimeMs: Long = 0L
  @Volatile
  private var alarmStartedAtMs: Long = 0L
  @Volatile
  private var baselineSilencedAtMs: Long = 0L
  @Volatile
  private var lastSilenceBroadcastAtMs: Long = 0L
  @Volatile
  private var lastSilenceBroadcastKey: String = ""
  private val scope = CoroutineScope(Dispatchers.Default + SupervisorJob())

  fun getCurrentOrderId(): String = currentOrderId

  fun getCurrentOrderTimeMs(): Long = currentOrderTimeMs

  fun getAlarmStartedAtMs(): Long = alarmStartedAtMs

  fun getBaselineSilencedAtMs(): Long = baselineSilencedAtMs

  fun shouldStopForRemoteSilence(context: Context, remoteSilencedAt: Long): Boolean {
    if (!isAlarmActive) return false
    val activeId = currentOrderId.trim()
    val orderTime = currentOrderTimeMs
    val baseline = baselineSilencedAtMs
    val activeOrderSilenced = activeId.isNotBlank() && AdminOrderBackgroundService.isOrderSilenced(context, activeId)
    if (activeOrderSilenced) return true
    if (remoteSilencedAt <= 0L) return false

    val matchesStartedWindow = remoteSilencedAt >= (alarmStartedAtMs - 2_500L)
    val matchesOrderTimestamp = orderTime > 0L && remoteSilencedAt >= orderTime && remoteSilencedAt > baseline
    val matchesAnonymousDelta = activeId.isBlank() && remoteSilencedAt > baseline
    return matchesStartedWindow || matchesOrderTimestamp || matchesAnonymousDelta
  }

  private fun sendLocalSilencedBroadcast(context: Context?, silencedOrderId: String) {
    val appCtx = context?.applicationContext ?: return
    try {
      val intent = Intent(ACTION_ALARM_SILENCED_LOCALLY).apply {
        setPackage(appCtx.packageName)
        putExtra("order_id", silencedOrderId)
      }
      appCtx.sendBroadcast(intent)
    } catch (_: Exception) {}
  }

  @Synchronized
  fun playOrderAlarm(context: Context, orderId: String = "", orderTimeMs: Long = 0L) {
    val cleanId = orderId.trim()
    if (cleanId.isNotBlank() && AdminOrderBackgroundService.shouldSuppressOrderAlarm(context, cleanId, orderTimeMs)) {
      Log.i(TAG, "🔇 Skipping alarm for #$cleanId — already silenced remotely")
      return
    }
    if (cleanId.isNotBlank()) {
      currentOrderId = cleanId
    }
    if (orderTimeMs > 0L) {
      currentOrderTimeMs = orderTimeMs
    }
    // If already actively playing our order chime, keep playing smoothly without stuttering/restarting
    if (isAlarmActive && (try { mediaPlayer?.isPlaying == true } catch (_: Exception) { false })) {
      refreshScreenWakeLock(context)
      return
    }

    stopOrderAlarm(context = null, notifyUi = false)
    isAlarmActive = true
    alarmStartedAtMs = System.currentTimeMillis()
    baselineSilencedAtMs = AdminOrderBackgroundService.getLastRemoteSilencedAtMs(context)
    if (cleanId.isNotBlank()) {
      currentOrderId = cleanId
    }
    currentOrderTimeMs = if (orderTimeMs > 0L) orderTimeMs else alarmStartedAtMs

    // 1. Acquire WakeLock to light up / wake the device even if screen is locked
    refreshScreenWakeLock(context)

    // 2. Ensure audible alarm volume; fall back to USAGE_MEDIA if STREAM_ALARM is locked at 0
    val appCtx = context.applicationContext
    val audioManager = appCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    var useMediaFallbackStream = false

    if (audioManager != null) {
      try {
        val maxAlarm = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        val curAlarm = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
        if (maxAlarm > 0 && curAlarm < (maxAlarm * 0.75f).toInt().coerceAtLeast(1)) {
          val targetAlarm = (maxAlarm * 0.85f).toInt().coerceAtLeast(1)
          try {
            audioManager.setStreamVolume(AudioManager.STREAM_ALARM, targetAlarm, 0)
          } catch (_: SecurityException) {
            // DND or system policy prevented changing STREAM_ALARM
          } catch (_: Exception) {}
        }
        val finalAlarm = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
        if (finalAlarm <= 0) {
          useMediaFallbackStream = true
          val maxMusic = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
          val curMusic = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
          if (maxMusic > 0 && curMusic < (maxMusic * 0.75f).toInt().coerceAtLeast(1)) {
            val targetMusic = (maxMusic * 0.85f).toInt().coerceAtLeast(1)
            try {
              audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, targetMusic, 0)
            } catch (_: Exception) {}
          }
        }
      } catch (e: Exception) {
        Log.w(TAG, "Volume check notice: ${e.message}")
      }
    }

    val chosenUsage = if (useMediaFallbackStream) AudioAttributes.USAGE_MEDIA else AudioAttributes.USAGE_ALARM
    val chosenStream = if (useMediaFallbackStream) AudioManager.STREAM_MUSIC else AudioManager.STREAM_ALARM
    val alarmAttributes = AudioAttributes.Builder()
      .setUsage(chosenUsage)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
          .setAudioAttributes(alarmAttributes)
          .setAcceptsDelayedFocusGain(false)
          .setOnAudioFocusChangeListener { }
          .build()
        audioFocusRequest = req
        audioManager?.requestAudioFocus(req)
      } else {
        @Suppress("DEPRECATION")
        audioManager?.requestAudioFocus(null, chosenStream, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
      }
    } catch (e: Exception) {
      Log.w(TAG, "AudioFocus notice: ${e.message}")
    }

    // 3. Play ONLY our custom Order Notification Chime raw asset (zero phone ringtones!)
    var startedMedia = false
    var mp: MediaPlayer? = null
    try {
      val chimeUri = Uri.parse("android.resource://${appCtx.packageName}/${R.raw.nutrolix_order_alert}")
      mp = MediaPlayer().apply {
        setAudioAttributes(alarmAttributes)
        setWakeMode(appCtx, PowerManager.PARTIAL_WAKE_LOCK)
        setVolume(1.0f, 1.0f)
        setOnErrorListener { failedPlayer, _, _ ->
          try { failedPlayer.release() } catch (_: Exception) {}
          if (mediaPlayer === failedPlayer) {
            mediaPlayer = null
          }
          true
        }
        setDataSource(appCtx, chimeUri)
        prepare()
        isLooping = true
        start()
      }
      mediaPlayer = mp
      startedMedia = true
      Log.i(TAG, "Started single clean Nutrolix Order Notification Chime (stream=${if (useMediaFallbackStream) "MUSIC" else "ALARM"})")
    } catch (e: Exception) {
      Log.e(TAG, "Failed playing custom order chime raw resource: ${e.message}")
      try { mp?.release() } catch (_: Exception) {}
    }

    if (!startedMedia) {
      startFallbackChimeTone(chosenStream)
    }

    // 4. Rhythmic vibration loop (no extra audio)
    startVibrationLoop(appCtx)
  }

  private fun refreshScreenWakeLock(context: Context) {
    try {
      val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (screenWakeLock?.isHeld == true) {
        try { screenWakeLock?.release() } catch (_: Exception) {}
      }
      @Suppress("DEPRECATION")
      screenWakeLock = pm?.newWakeLock(
        PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
        "Nutrolix:NewOrderWakeLock"
      )?.apply {
        setReferenceCounted(false)
        acquire(45000L)
      }
    } catch (_: Exception) {}
  }

  private fun startFallbackChimeTone(streamType: Int = AudioManager.STREAM_ALARM) {
    ringJob?.cancel()
    ringJob = scope.launch {
      var toneGen: ToneGenerator? = null
      try {
        toneGen = ToneGenerator(streamType, 100)
        while (isActive && isAlarmActive) {
          toneGen.startTone(ToneGenerator.TONE_PROP_BEEP2, 300)
          delay(450)
          if (!isAlarmActive) break
          toneGen.startTone(ToneGenerator.TONE_PROP_ACK, 300)
          delay(1200)
        }
      } catch (_: Exception) {
      } finally {
        try { toneGen?.release() } catch (_: Exception) {}
      }
    }
  }

  private fun startVibrationLoop(context: Context) {
    vibrationJob?.cancel()
    vibrationJob = scope.launch {
      val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        vm?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      }

      var cycles = 0
      while (isActive && isRinging() && cycles < 45) {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val attrs = VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM)
            vibrator?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 450, 200, 450), -1), attrs)
          } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 450, 200, 450), -1))
          } else {
            @Suppress("DEPRECATION")
            vibrator?.vibrate(longArrayOf(0, 450, 200, 450), -1)
          }
        } catch (_: Exception) {}
        delay(1600)
        cycles++
      }
    }
  }

  @Synchronized
  fun stopOrderAlarm(context: Context? = null, notifyUi: Boolean = true) {
    val previousOrderId = currentOrderId
    isAlarmActive = false

    val mp = mediaPlayer
    mediaPlayer = null
    if (mp != null) {
      try {
        if (mp.isPlaying) {
          mp.stop()
        }
      } catch (_: Exception) {}
      try {
        mp.release()
      } catch (_: Exception) {}
    }

    try {
      ringJob?.cancel()
      ringJob = null
    } catch (_: Exception) {}

    try {
      vibrationJob?.cancel()
      vibrationJob = null
    } catch (_: Exception) {}

    if (context != null) {
      try {
        val am = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          audioFocusRequest?.let { am?.abandonAudioFocusRequest(it) }
        } else {
          @Suppress("DEPRECATION")
          am?.abandonAudioFocus(null)
        }
      } catch (_: Exception) {}
    }
    audioFocusRequest = null

    try {
      if (screenWakeLock?.isHeld == true) {
        screenWakeLock?.release()
      }
      screenWakeLock = null
    } catch (_: Exception) {}

    if (notifyUi && context != null) {
      sendLocalSilencedBroadcast(context, previousOrderId)
    }
  }

  @Synchronized
  fun isRinging(): Boolean = isAlarmActive

  /**
   * Broadcasts a cross-device STOP_RING command to the Nutrolix server so every other
   * Admin phone immediately stops ringing and clears the order alert notification.
   */
  fun broadcastSilenceToAllAdminDevices(
    context: Context,
    orderId: String = "",
    reason: String = "admin_device_tap"
  ) {
    val appCtx = context.applicationContext
    val resolvedOrderId = orderId.trim().ifBlank { currentOrderId }
    val now = System.currentTimeMillis()
    AdminOrderBackgroundService.markOrderSilenced(appCtx, resolvedOrderId, now)

    val dedupKey = "${resolvedOrderId}|${reason}"
    if (dedupKey == lastSilenceBroadcastKey && (now - lastSilenceBroadcastAtMs) < 1000L) return
    lastSilenceBroadcastKey = dedupKey
    lastSilenceBroadcastAtMs = now

    Thread {
      broadcastSilenceToAllAdminDevicesBlocking(appCtx, resolvedOrderId, reason)
    }.start()
  }

  fun broadcastSilenceToAllAdminDevicesBlocking(
    context: Context,
    orderId: String = "",
    reason: String = "admin_device_tap"
  ): Boolean {
    val appCtx = context.applicationContext
    val resolvedOrderId = orderId.trim().ifBlank { currentOrderId }
    val now = System.currentTimeMillis()
    AdminOrderBackgroundService.markOrderSilenced(appCtx, resolvedOrderId, now)

    val deviceId = try {
      val prefs = appCtx.getSharedPreferences("nutrolix_admin_fcm_prefs", Context.MODE_PRIVATE)
      prefs.getString("device_id", null) ?: java.util.UUID.randomUUID().toString().also {
        prefs.edit().putString("device_id", it).apply()
      }
    } catch (_: Exception) {
      ""
    }

    val recentKnownIds = AdminOrderBackgroundService.getRecentSilencedOrderIds(appCtx)
    val body = org.json.JSONObject().apply {
      put("orderId", resolvedOrderId)
      put("silencedOrderIds", org.json.JSONArray(recentKnownIds))
      put("deviceId", deviceId)
      put("reason", reason)
    }.toString()

    val retryDelaysMs = longArrayOf(0L, 450L, 1200L)
    for (attempt in retryDelaysMs.indices) {
      if (retryDelaysMs[attempt] > 0L) {
        try { Thread.sleep(retryDelaysMs[attempt]) } catch (_: InterruptedException) { break }
      }
      var conn: java.net.HttpURLConnection? = null
      try {
        val url = java.net.URL("https://nutrolix.in/api/admin/silence-order-ring")
        conn = (url.openConnection() as java.net.HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 7000
          readTimeout = 7000
          doOutput = true
          useCaches = false
          setRequestProperty("Content-Type", "application/json")
        }
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        Log.i(TAG, "Cross-device silence broadcast (attempt=${attempt + 1}, order=$resolvedOrderId, reason=$reason, http=$code)")
        if (code in 200..299) {
          try {
            val respText = conn.inputStream.bufferedReader().use { it.readText() }
            val respObj = org.json.JSONObject(respText)
            val srvTs = respObj.optLong("silencedAt", 0L)
            val arr = respObj.optJSONArray("silencedOrderIds")
            val csv = buildString {
              if (arr != null) {
                for (i in 0 until arr.length()) {
                  val s = arr.optString(i, "").trim()
                  if (s.isNotBlank()) {
                    if (isNotEmpty()) append(",")
                    append(s)
                  }
                }
              }
            }
            AdminOrderBackgroundService.applyRemoteSilenceMetadata(appCtx, srvTs, csv)
          } catch (_: Exception) {}
          return true
        }
      } catch (e: Exception) {
        Log.w(TAG, "Cross-device silence broadcast attempt ${attempt + 1} notice: ${e.message}")
      } finally {
        try { conn?.disconnect() } catch (_: Exception) {}
      }
    }
    return false
  }
}

/**
 * Continuous ringing alert for store admins.
 * Delegates to OrderAlarmPlayer for synchronized lock screen & background audio.
 */
class AdminAlertSoundManager(private val context: Context) {
  fun startAlertRing(onBeep: () -> Unit = {}) {
    OrderAlarmPlayer.playOrderAlarm(context)
    onBeep()
  }

  fun stopAlertRing() {
    OrderAlarmPlayer.stopOrderAlarm(context)
  }

  fun isRinging(): Boolean = OrderAlarmPlayer.isRinging()
}
