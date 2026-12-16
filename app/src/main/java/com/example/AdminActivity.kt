package com.example

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlarmManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.*
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.NotificationsOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import com.example.service.AdminOrderBackgroundService
import com.example.ui.theme.MyApplicationTheme
import com.example.util.OrderAlarmPlayer
import com.example.util.OrderNotificationHelper
import com.example.util.PullToRefreshWebViewWrapper
import kotlinx.coroutines.delay

class AdminActivity : ComponentActivity() {

  companion object {
    const val PRIMARY_ADMIN_URL = "file:///android_asset/web/admin.html"
    const val LIVE_SERVER_ADMIN_URL = "https://nutrolix.in/admin"
  }

  // File upload callback for WebChromeClient (Product Image uploads)
  var filePathCallback: ValueCallback<Array<Uri>>? = null

  private val fileChooserLauncher = registerForActivityResult(
    ActivityResultContracts.StartActivityForResult()
  ) { result ->
    if (result.resultCode == Activity.RESULT_OK) {
      val data = result.data
      val clipData = data?.clipData
      val uris = if (clipData != null && clipData.itemCount > 0) {
        Array(clipData.itemCount) { i -> clipData.getItemAt(i).uri }
      } else {
        WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
      }
      filePathCallback?.onReceiveValue(uris)
    } else {
      filePathCallback?.onReceiveValue(null)
    }
    filePathCallback = null
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    configureLockscreenVisibility()

    // Initialize notification channels and real-time 24/7 background order alert service
    OrderNotificationHelper.initChannel(this)
    AdminOrderBackgroundService.scheduleWatchdogAlarm(this)
    AdminOrderBackgroundService.start(this)

    // Only stop alarm if user explicitly tapped the notification to open/silence
    handleIntentAlarmStop(intent)
    requestBatteryOptimizationExemptionIfNeeded()
    requestExactAlarmPermissionIfNeeded()

    setContent {
      MyApplicationTheme {
        NutrolixAdminWebViewApp(
          onOpenFileChooser = { callback, params ->
            filePathCallback = callback
            try {
              val intent = params.createIntent()
              if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
              }
              fileChooserLauncher.launch(intent)
              true
            } catch (_: Exception) {
              filePathCallback?.onReceiveValue(null)
              filePathCallback = null
              false
            }
          }
        )
      }
    }
  }

  private fun configureLockscreenVisibility() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    } else {
      @Suppress("DEPRECATION")
      window.addFlags(
        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
          WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
          WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
      )
    }
  }

  private fun handleIntentAlarmStop(targetIntent: Intent?) {
    val explicitStop = targetIntent?.getBooleanExtra("stop_alarm_on_open", false) == true
    if (explicitStop) {
      val orderId = targetIntent?.getStringExtra("order_id").orEmpty().ifBlank { OrderAlarmPlayer.getCurrentOrderId() }
      OrderAlarmPlayer.stopOrderAlarm(this)
      OrderNotificationHelper.cancelAllAdminOrderNotifications(this)
      if (orderId.isNotBlank()) {
        OrderNotificationHelper.cancelAdminOrderNotification(this, orderId)
      }
      OrderAlarmPlayer.broadcastSilenceToAllAdminDevices(this, orderId, "notification_tap")
      targetIntent?.removeExtra("stop_alarm_on_open")
    }
  }

  @SuppressLint("BatteryLife")
  private fun requestBatteryOptimizationExemptionIfNeeded() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      try {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        if (!pm.isIgnoringBatteryOptimizations(packageName)) {
          val prefs = getSharedPreferences("nutrolix_admin_ui_prefs", Context.MODE_PRIVATE)
          if (!prefs.getBoolean("battery_opt_prompted_v1", false)) {
            prefs.edit().putBoolean("battery_opt_prompted_v1", true).apply()
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
              data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
          }
        }
      } catch (_: Exception) {}
    }
  }

  private fun requestExactAlarmPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      try {
        val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        if (!am.canScheduleExactAlarms()) {
          val prefs = getSharedPreferences("nutrolix_admin_ui_prefs", Context.MODE_PRIVATE)
          if (!prefs.getBoolean("exact_alarm_prompted_v1", false)) {
            prefs.edit().putBoolean("exact_alarm_prompted_v1", true).apply()
            val intent = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
              data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
          }
        }
      } catch (_: Exception) {}
    }
  }

  override fun onResume() {
    super.onResume()
    // Ensure service & watchdog stay alive whenever admin opens terminal — NEVER silently stop an active ring
    AdminOrderBackgroundService.scheduleWatchdogAlarm(this)
    AdminOrderBackgroundService.start(this)
    handleIntentAlarmStop(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntentAlarmStop(intent)
  }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun NutrolixAdminWebViewApp(
  onOpenFileChooser: (ValueCallback<Array<Uri>>, WebChromeClient.FileChooserParams) -> Boolean
) {
  val context = LocalContext.current
  var webViewInstance by remember { mutableStateOf<WebView?>(null) }
  var loadingProgress by remember { mutableIntStateOf(0) }
  var isPageLoading by remember { mutableStateOf(true) }
  var lastBackPressTime by remember { mutableLongStateOf(0L) }
  var isAlarmRinging by remember { mutableStateOf(OrderAlarmPlayer.isRinging()) }

  // Poll native alarm state & listen for instant local/remote silence broadcasts
  LaunchedEffect(Unit) {
    var wasRinging = OrderAlarmPlayer.isRinging()
    while (true) {
      val nowRinging = OrderAlarmPlayer.isRinging()
      if (wasRinging && !nowRinging) {
        webViewInstance?.evaluateJavascript(
          "try { if (typeof window.acknowledgeActiveAlarm === 'function') window.acknowledgeActiveAlarm('', { fromRemote: true }); } catch(e) {}",
          null
        )
      }
      wasRinging = nowRinging
      isAlarmRinging = nowRinging
      delay(350L)
    }
  }

  DisposableEffect(context) {
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        isAlarmRinging = false
        webViewInstance?.evaluateJavascript(
          "try { if (typeof window.acknowledgeActiveAlarm === 'function') window.acknowledgeActiveAlarm('', { fromRemote: true }); } catch(e) {}",
          null
        )
      }
    }
    val filter = IntentFilter(OrderAlarmPlayer.ACTION_ALARM_SILENCED_LOCALLY)
    try {
      ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    } catch (_: Exception) {}
    onDispose {
      try { context.unregisterReceiver(receiver) } catch (_: Exception) {}
    }
  }

  fun registerAdminFcmToken() {
    val prefs = context.getSharedPreferences("nutrolix_admin_fcm_prefs", Context.MODE_PRIVATE)
    val deviceId = prefs.getString("device_id", null) ?: java.util.UUID.randomUUID().toString().also {
      prefs.edit().putString("device_id", it).apply()
    }
    try {
      val hasFirebase = com.google.firebase.FirebaseApp.getApps(context).isNotEmpty() ||
        com.google.firebase.FirebaseApp.initializeApp(context) != null
      if (!hasFirebase) return
      com.google.firebase.messaging.FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        if (task.isSuccessful && !task.result.isNullOrBlank()) {
          val fcmTok = task.result!!
          Thread {
            try {
              val url = java.net.URL("https://nutrolix.in/api/notifications/register-token")
              val conn = (url.openConnection() as java.net.HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 8000
                readTimeout = 8000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
              }
              val body = org.json.JSONObject().apply {
                put("uid", "nutrolix_admin_device")
                put("deviceId", deviceId)
                put("role", "admin")
                put("platform", "android-admin-apk")
                put("fcmToken", fcmTok)
                put("token", fcmTok)
              }.toString()
              conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
              conn.responseCode
              conn.disconnect()
            } catch (_: Exception) {}
          }.start()
        }
      }
    } catch (_: Throwable) {}
  }

  // Runtime Notification Permission launcher for Android 13+
  val notificationPermissionLauncher = rememberLauncherForActivityResult(
    contract = ActivityResultContracts.RequestPermission()
  ) { granted ->
    if (granted) {
      registerAdminFcmToken()
    }
  }

  LaunchedEffect(Unit) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    registerAdminFcmToken()
  }

  // Handle Android hardware/gesture back press
  BackHandler(enabled = true) {
    if (webViewInstance?.canGoBack() == true) {
      webViewInstance?.goBack()
    } else {
      val currentTime = System.currentTimeMillis()
      if (currentTime - lastBackPressTime < 2000) {
        (context as? Activity)?.finish()
      } else {
        lastBackPressTime = currentTime
        Toast.makeText(context, "Press back again to exit Nutrolix Admin", Toast.LENGTH_SHORT).show()
      }
    }
  }

  Scaffold(
    contentWindowInsets = WindowInsets.safeDrawing
  ) { innerPadding ->
    Box(
      modifier = Modifier
        .fillMaxSize()
        .padding(innerPadding)
        .background(Color(0xFF064E3B))
    ) {
      AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
          var ptrWrapper: PullToRefreshWebViewWrapper? = null
          var isUsingOfflineFallback = false
          var hasSetInitialTab = false
          val webView = WebView(ctx).apply {
            layoutParams = ViewGroup.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT,
              ViewGroup.LayoutParams.MATCH_PARENT
            )

            setLayerType(View.LAYER_TYPE_NONE, null)

            settings.apply {
              javaScriptEnabled = true
              domStorageEnabled = true
              mediaPlaybackRequiresUserGesture = false
              allowFileAccess = true
              allowContentAccess = true
              allowFileAccessFromFileURLs = true
              allowUniversalAccessFromFileURLs = true
              mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
              useWideViewPort = false
              loadWithOverviewMode = false
              setSupportZoom(false)
              builtInZoomControls = false
              displayZoomControls = false
              // Always request current website assets; APK should not pin an old web build.
              cacheMode = WebSettings.LOAD_NO_CACHE
              databaseEnabled = true
            }

            // Expose native Android bridge to admin JavaScript
            addJavascriptInterface(
              object {
                @JavascriptInterface
                fun stopAlarm() {
                  val orderId = OrderAlarmPlayer.getCurrentOrderId()
                  OrderAlarmPlayer.stopOrderAlarm(ctx, notifyUi = true)
                  OrderNotificationHelper.cancelAllAdminOrderNotifications(ctx)
                  OrderAlarmPlayer.broadcastSilenceToAllAdminDevices(ctx, orderId, "webview_bridge_stop")
                }

                @JavascriptInterface
                fun stopAlarmFromRemote() {
                  OrderAlarmPlayer.stopOrderAlarm(ctx, notifyUi = true)
                  OrderNotificationHelper.cancelAllAdminOrderNotifications(ctx)
                }

                @JavascriptInterface
                fun playAlarm() {
                  OrderAlarmPlayer.playOrderAlarm(ctx)
                }

                @JavascriptInterface
                fun playAlarmForOrder(orderId: String, orderTimeMs: Long) {
                  OrderAlarmPlayer.playOrderAlarm(ctx, orderId, orderTimeMs)
                }

                @JavascriptInterface
                fun testAlarm() {
                  OrderAlarmPlayer.playOrderAlarm(ctx)
                  (ctx as? Activity)?.runOnUiThread {
                    Toast.makeText(ctx, "🔔 Testing Order Ring — Tap red bar to silence", Toast.LENGTH_SHORT).show()
                  }
                }

                @JavascriptInterface
                fun vibrateDevice(ms: Long) {
                  try {
                    val vibrator = ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                      vibrator?.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE))
                    } else {
                      @Suppress("DEPRECATION")
                      vibrator?.vibrate(ms)
                    }
                  } catch (_: Exception) {}
                }

                @JavascriptInterface
                fun showToast(message: String) {
                  (ctx as? Activity)?.runOnUiThread {
                    Toast.makeText(ctx, message, Toast.LENGTH_SHORT).show()
                  }
                }

                @JavascriptInterface
                fun openExternalUrl(url: String) {
                  val clean = url.trim()
                  val isAllowed = clean.startsWith("https://", ignoreCase = true) ||
                    clean.startsWith("http://", ignoreCase = true) ||
                    clean.startsWith("geo:", ignoreCase = true) ||
                    clean.startsWith("tel:", ignoreCase = true) ||
                    clean.startsWith("whatsapp://", ignoreCase = true) ||
                    clean.startsWith("mailto:", ignoreCase = true)
                  if (!isAllowed) return
                  (ctx as? Activity)?.runOnUiThread {
                    val isMapsUrl = clean.startsWith("geo:", ignoreCase = true) ||
                      clean.contains("google.com/maps", ignoreCase = true) ||
                      clean.contains("maps.google.com", ignoreCase = true) ||
                      clean.contains("maps.app.goo.gl", ignoreCase = true) ||
                      clean.contains("goo.gl/maps", ignoreCase = true)
                    if (isMapsUrl) {
                      try {
                        val mapsIntent = Intent(Intent.ACTION_VIEW, Uri.parse(clean)).apply {
                          setPackage("com.google.android.apps.maps")
                          flags = Intent.FLAG_ACTIVITY_NEW_TASK
                        }
                        ctx.startActivity(mapsIntent)
                        return@runOnUiThread
                      } catch (_: Exception) {
                        // Fall through to generic ACTION_VIEW if Google Maps app is unavailable
                      }
                    }
                    try {
                      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(clean)).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK
                      }
                      ctx.startActivity(intent)
                    } catch (_: Exception) {
                      Toast.makeText(ctx, "Unable to open link on this device", Toast.LENGTH_SHORT).show()
                    }
                  }
                }

                @JavascriptInterface
                fun isPinUnlocked(): Boolean {
                  return try {
                    ctx.getSharedPreferences("nutrolix_admin_prefs", Context.MODE_PRIVATE)
                      .getBoolean("admin_pin_unlocked", false)
                  } catch (_: Exception) {
                    false
                  }
                }

                @JavascriptInterface
                fun setPinUnlocked(unlocked: Boolean) {
                  try {
                    ctx.getSharedPreferences("nutrolix_admin_prefs", Context.MODE_PRIVATE)
                      .edit()
                      .putBoolean("admin_pin_unlocked", unlocked)
                      .apply()
                  } catch (_: Exception) {}
                }
              },
              "NutrolixAdminNativeBridge"
            )

            webChromeClient = object : WebChromeClient() {
              override fun onProgressChanged(view: WebView?, newProgress: Int) {
                loadingProgress = newProgress
                isPageLoading = newProgress < 100
              }

              override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
              ): Boolean {
                return if (filePathCallback != null && fileChooserParams != null) {
                  onOpenFileChooser(filePathCallback, fileChooserParams)
                } else false
              }
            }

            webViewClient = object : WebViewClient() {
              override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
              ): Boolean {
                val url = request?.url?.toString() ?: return false

                // Handle Android intent:// redirects (e.g., Google Maps web redirecting to Google Maps app)
                if (url.startsWith("intent://", ignoreCase = true)) {
                  try {
                    val intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME).apply {
                      addCategory(Intent.CATEGORY_BROWSABLE)
                      component = null
                      selector = null
                      flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    try {
                      ctx.startActivity(intent)
                      return true
                    } catch (_: Exception) {
                      val fallbackUrl = intent.getStringExtra("browser_fallback_url")
                      if (!fallbackUrl.isNullOrBlank() && (fallbackUrl.startsWith("https://") || fallbackUrl.startsWith("http://"))) {
                        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl)).apply {
                          flags = Intent.FLAG_ACTIVITY_NEW_TASK
                        })
                        return true
                      }
                    }
                  } catch (_: Exception) {}
                  return true
                }

                // Handle Google Maps links natively in Google Maps app first
                val isMapsLink = url.startsWith("geo:", ignoreCase = true) ||
                  url.startsWith("https://www.google.com/maps", ignoreCase = true) ||
                  url.startsWith("https://maps.google.com", ignoreCase = true) ||
                  url.startsWith("https://maps.app.goo.gl", ignoreCase = true) ||
                  url.startsWith("https://goo.gl/maps", ignoreCase = true)
                if (isMapsLink) {
                  try {
                    val mapsIntent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                      setPackage("com.google.android.apps.maps")
                      flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    ctx.startActivity(mapsIntent)
                    return true
                  } catch (_: Exception) {
                    try {
                      ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK
                      })
                    } catch (_: Exception) {}
                    return true
                  }
                }

                // Handle WhatsApp, Call & Mail links
                val isExternalIntent = url.startsWith("https://wa.me/", ignoreCase = true) ||
                  url.startsWith("whatsapp://", ignoreCase = true) ||
                  url.startsWith("tel:", ignoreCase = true) ||
                  url.startsWith("mailto:", ignoreCase = true)
                if (isExternalIntent) {
                  try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                      flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    ctx.startActivity(intent)
                    return true
                  } catch (_: Exception) {
                    return true
                  }
                }

                return false
              }

              override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                isPageLoading = false
                ptrWrapper?.finishRefreshing()
                if (Uri.parse(url ?: "").host.equals(Uri.parse(AdminActivity.LIVE_SERVER_ADMIN_URL).host, ignoreCase = true)) {
                  isUsingOfflineFallback = false
                }
                view?.evaluateJavascript("window.__nutrolixNativePtr = true;", null)

                // Automatically switch to All Orders & Shipping on initial boot
                if (!hasSetInitialTab) {
                  hasSetInitialTab = true
                  view?.evaluateJavascript(
                    """
                    (function() {
                      try {
                        if (typeof window.switchTab === 'function') {
                          window.switchTab('packaged-orders');
                        }
                      } catch(e) {}
                    })();
                    """.trimIndent(),
                    null
                  )
                }
              }

              override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
              ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                  isPageLoading = false
                  ptrWrapper?.finishRefreshing()
                  val errorCode = error?.errorCode
                  val isConnectivityFailure =
                    errorCode == WebViewClient.ERROR_HOST_LOOKUP ||
                    errorCode == WebViewClient.ERROR_CONNECT ||
                    errorCode == WebViewClient.ERROR_TIMEOUT ||
                    errorCode == WebViewClient.ERROR_IO
                  val liveHost = Uri.parse(AdminActivity.LIVE_SERVER_ADMIN_URL).host
                  val failedHost = request.url?.host
                  if (isConnectivityFailure &&
                    failedHost.equals(liveHost, ignoreCase = true) &&
                    !isUsingOfflineFallback
                  ) {
                    isUsingOfflineFallback = true
                    view?.loadUrl(AdminActivity.PRIMARY_ADMIN_URL)
                  }
                }
              }
            }
          }
          PullToRefreshWebViewWrapper(ctx, webView) { wv ->
            wv.clearCache(true)
            if (isUsingOfflineFallback) {
              isUsingOfflineFallback = false
              wv.loadUrl(AdminActivity.LIVE_SERVER_ADMIN_URL)
            } else {
              wv.reload()
            }
          }.also {
            ptrWrapper = it
            webView.clearCache(true)
            webView.loadUrl(AdminActivity.LIVE_SERVER_ADMIN_URL)
            webViewInstance = webView
          }
        },
        update = { wrapper -> webViewInstance = wrapper.webView }
      )

      // Native Lockscreen-Safe Order Bell Silence Pill whenever alarm is actively ringing
      if (isAlarmRinging) {
        Button(
          onClick = {
            val orderId = OrderAlarmPlayer.getCurrentOrderId()
            OrderAlarmPlayer.stopOrderAlarm(context)
            OrderNotificationHelper.cancelAllAdminOrderNotifications(context)
            OrderAlarmPlayer.broadcastSilenceToAllAdminDevices(context, orderId, "admin_banner_tap")
            isAlarmRinging = false
            webViewInstance?.evaluateJavascript(
              "try { if (typeof window.acknowledgeActiveAlarm === 'function') window.acknowledgeActiveAlarm('', { fromRemote: true }); } catch(e) {}",
              null
            )
          },
          colors = ButtonDefaults.buttonColors(
            containerColor = Color(0xFFDC2626),
            contentColor = Color.White
          ),
          shape = RoundedCornerShape(28.dp),
          modifier = Modifier
            .align(Alignment.TopCenter)
            .padding(top = 12.dp, start = 16.dp, end = 16.dp)
            .heightIn(min = 48.dp)
            .testTag("silence_order_alarm_button")
        ) {
          Icon(
            imageVector = Icons.Filled.NotificationsOff,
            contentDescription = "Silence Order Bell"
          )
          Spacer(modifier = Modifier.width(8.dp))
          Text(
            text = "NEW ORDER RINGING — TAP TO SILENCE BELL",
            fontWeight = FontWeight.Bold
          )
        }
      }

      // Linear Loading Indicator
      if (isPageLoading) {
        LinearProgressIndicator(
          progress = { loadingProgress / 100f },
          modifier = Modifier
            .fillMaxWidth()
            .height(3.dp)
            .align(Alignment.TopCenter),
          color = Color(0xFFF59E0B),
          trackColor = Color.Transparent
        )
      }
    }
  }
}
