package com.example.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.util.Log
import com.example.service.AdminOrderBackgroundService
import com.example.util.OrderAlarmPlayer
import com.example.util.OrderNotificationHelper

/**
 * Reliable BroadcastReceiver for notification shade "Silence Bell" action.
 * Unlike PendingIntent.getService (often throttled on Android 8+), BroadcastReceiver + goAsync()
 * executes immediately even in Doze/background, stops the local alarm, clears notifications,
 * and reliably broadcasts STOP_RING to all other Admin devices.
 */
class AdminSilenceReceiver : BroadcastReceiver() {

  companion object {
    private const val TAG = "AdminSilenceReceiver"
    const val ACTION_SILENCE_BELL = "com.example.nutrolix.ACTION_SILENCE_BELL_BROADCAST"
  }

  override fun onReceive(context: Context, intent: Intent?) {
    val appCtx = context.applicationContext
    val orderId = intent?.getStringExtra("order_id").orEmpty().ifBlank { OrderAlarmPlayer.getCurrentOrderId() }
    val silencedAt = System.currentTimeMillis()

    // 1. Stop sound & clear notification shade synchronously on main broadcast thread
    OrderAlarmPlayer.stopOrderAlarm(appCtx, notifyUi = true)
    OrderNotificationHelper.cancelAllAdminOrderNotifications(appCtx)
    if (orderId.isNotBlank()) {
      OrderNotificationHelper.cancelAdminOrderNotification(appCtx, orderId)
    }
    AdminOrderBackgroundService.markOrderSilenced(appCtx, orderId, silencedAt)

    // 2. Broadcast cross-device STOP_RING via HTTP with retries using goAsync()
    val pendingResult = goAsync()
    val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wakeLock = try {
      pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nutrolix:SilenceBroadcastLock")?.apply {
        setReferenceCounted(false)
        acquire(12_000L)
      }
    } catch (_: Exception) {
      null
    }

    Thread {
      try {
        OrderAlarmPlayer.broadcastSilenceToAllAdminDevicesBlocking(
          context = appCtx,
          orderId = orderId,
          reason = "notification_silence_action"
        )
      } catch (e: Exception) {
        Log.w(TAG, "Silence broadcast receiver error: ${e.message}")
      } finally {
        try {
          if (wakeLock?.isHeld == true) wakeLock.release()
        } catch (_: Exception) {}
        try {
          pendingResult.finish()
        } catch (_: Exception) {}
      }
    }.start()
  }
}
