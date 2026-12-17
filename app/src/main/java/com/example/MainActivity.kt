package com.example

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.location.Geocoder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import com.example.auth.PhoneAuthService
import com.example.auth.PhoneOtpStartResult
import com.example.auth.PhoneOtpVerifyResult
import com.example.data.FirestoreService
import com.example.service.NutrolixFirebaseMessagingService
import com.example.ui.onboarding.NutrolixLaunchStage
import com.example.ui.onboarding.NutrolixNativeSplashScreen
import com.example.ui.onboarding.NutrolixOnboardingFlow
import com.example.ui.onboarding.NutrolixOnboardingPrefs
import com.example.ui.theme.MyApplicationTheme
import android.content.ActivityNotFoundException
import com.example.util.OrderNotificationHelper
import com.example.util.PullToRefreshWebViewWrapper
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.messaging.FirebaseMessaging
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.resume

class MainActivity : ComponentActivity() {

  companion object {
    const val PRIMARY_APP_URL = "file:///android_asset/web/index.html"
    const val LIVE_SERVER_URL = "https://nutrolix.in/"
    const val PREFS_AUTH = "nutrolix_auth_prefs"
    const val KEY_AUTH_UID = "uid"
    const val KEY_AUTH_PHONE = "verified_phone"
  }

  var filePathCallback: ValueCallback<Array<Uri>>? = null
  private val pendingDeepLinkState = mutableStateOf<String?>(null)

  private val fileChooserLauncher = registerForActivityResult(
    ActivityResultContracts.StartActivityForResult()
  ) { result ->
    if (result.resultCode == Activity.RESULT_OK) {
      val intentData = result.data
      val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, intentData)
      filePathCallback?.onReceiveValue(uris)
    } else {
      filePathCallback?.onReceiveValue(null)
    }
    filePathCallback = null
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    OrderNotificationHelper.initChannel(this)
    extractDeepLinkTarget(intent)?.let { pendingDeepLinkState.value = it }

    setContent {
      MyApplicationTheme {
        val deepLinkUrl by pendingDeepLinkState
        NutrolixSupplementBrandApp(
          deepLinkUrl = deepLinkUrl,
          onDeepLinkConsumed = { pendingDeepLinkState.value = null },
          onOpenFileChooser = { callback, params ->
            filePathCallback = callback
            try {
              val intent = params.createIntent()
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

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    extractDeepLinkTarget(intent)?.let { pendingDeepLinkState.value = it }
  }

  private fun extractDeepLinkTarget(intent: Intent?): String? {
    if (intent == null) return null
    val orderId = intent.getStringExtra("order_id") ?: ""
    val navigateTo = intent.getStringExtra("navigate_to") ?: ""
    val openUrl = intent.getStringExtra("open_url") ?: ""
    val intentUri = intent.data
    val dataHost = intentUri?.host?.lowercase() ?: ""
    val dataPath = intentUri?.encodedPath ?: ""
    val dataQuery = intentUri?.encodedQuery?.let { if (it.isNotBlank()) "?$it" else "" } ?: ""

    return when {
      intentUri != null &&
        (dataHost == "nutrolix.in" || dataHost == "www.nutrolix.in") &&
        (dataPath.startsWith("/track") || dataPath.startsWith("/orders") || dataPath.startsWith("/pay-cod")) ->
        "${LIVE_SERVER_URL.trimEnd('/')}$dataPath$dataQuery"
      openUrl.startsWith("https://nutrolix.in", ignoreCase = true) ||
        openUrl.startsWith("https://www.nutrolix.in", ignoreCase = true) -> openUrl
      openUrl.startsWith("/track") || openUrl.startsWith("/tracking") || openUrl.startsWith("/pay-cod") ->
        "${LIVE_SERVER_URL.trimEnd('/')}$openUrl"
      orderId.isNotBlank() -> "${LIVE_SERVER_URL.trimEnd('/')}/track/${Uri.encode(orderId)}"
      openUrl.contains("orders.html") -> {
        val q = openUrl.substringAfter("?", "")
        "${LIVE_SERVER_URL.trimEnd('/')}/orders.html" + if (q.isNotBlank()) "?$q" else ""
      }
      navigateTo == "orders" || navigateTo == "review_dialog" -> "${LIVE_SERVER_URL.trimEnd('/')}/orders.html"
      else -> null
    }
  }
}

private fun firebaseUserToJson(
  user: FirebaseUser,
  linked: Boolean = false,
  previousUid: String? = null,
  collisionWarning: String? = null
): JSONObject {
  val providers = JSONArray()
  user.providerData.forEach { info ->
    if (info.providerId != "firebase") {
      providers.put(info.providerId)
    }
  }
  return JSONObject().apply {
    put("uid", user.uid)
    put("email", user.email ?: "")
    put("name", user.displayName ?: user.email?.substringBefore("@") ?: "Nutrolix Customer")
    put("phone", user.phoneNumber ?: "")
    put("verifiedPhone", user.phoneNumber ?: "")
    put("photo", user.photoUrl?.toString() ?: "")
    put("providers", providers)
    put("linked", linked)
    put("previousUid", previousUid ?: "")
    put("collisionWarning", collisionWarning ?: "")
  }
}

@SuppressLint("SetJavaScriptEnabled", "MissingPermission")
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NutrolixSupplementBrandApp(
  deepLinkUrl: String? = null,
  onDeepLinkConsumed: () -> Unit = {},
  onOpenFileChooser: (ValueCallback<Array<Uri>>, WebChromeClient.FileChooserParams) -> Boolean
) {
  val context = LocalContext.current
  val activity = context as? Activity
  var webViewInstance by remember { mutableStateOf<WebView?>(null) }
  var lastBackPressTime by remember { mutableLongStateOf(0L) }

  val phoneAuthService = remember { PhoneAuthService() }
  val firestoreService = remember { FirestoreService(context) }
  val coroutineScope = rememberCoroutineScope()

  // Pending permission continuations (explicit consent before OS permission prompt)
  var pendingLocationCallback by remember { mutableStateOf<((Boolean) -> Unit)?>(null) }
  var pendingWebGeolocationRequest by remember { mutableStateOf<Pair<String?, GeolocationPermissions.Callback?>?>(null) }

  var triggerFcmSyncAfterPermission by remember { mutableStateOf(0) }

  val notificationPermissionLauncher = rememberLauncherForActivityResult(
    contract = ActivityResultContracts.RequestPermission()
  ) { granted ->
    if (granted) {
      triggerFcmSyncAfterPermission++
    }
  }

  val locationPermissionLauncher = rememberLauncherForActivityResult(
    contract = ActivityResultContracts.RequestMultiplePermissions()
  ) { permissions ->
    val granted = (permissions[Manifest.permission.ACCESS_FINE_LOCATION] == true) ||
      (permissions[Manifest.permission.ACCESS_COARSE_LOCATION] == true)

    pendingLocationCallback?.invoke(granted)
    pendingLocationCallback = null

    pendingWebGeolocationRequest?.let { (origin, callback) ->
      callback?.invoke(origin, granted, false)
      pendingWebGeolocationRequest = null
    }
  }

  fun hasLocationPermission(): Boolean {
    val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
    val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
    return fine || coarse
  }

  fun resolveCustomerIdentity(user: FirebaseUser?): Pair<String, String> {
    val authPrefs = context.getSharedPreferences(MainActivity.PREFS_AUTH, Context.MODE_PRIVATE)
    val prefUid = authPrefs.getString(MainActivity.KEY_AUTH_UID, "") ?: ""
    val prefPhone = authPrefs.getString(MainActivity.KEY_AUTH_PHONE, "") ?: ""
    val rawPhone = (user?.phoneNumber ?: "").ifBlank { prefPhone }
    val digits = rawPhone.filter { it.isDigit() }.takeLast(10)
    val rawUid = (user?.uid ?: "").ifBlank { prefUid }
    val resolvedUid = if (digits.length == 10 && digits.first() in '6'..'9') {
      "phone_$digits"
    } else {
      rawUid
    }
    return resolvedUid to digits
  }

  fun fetchAndSyncFcmToken(user: FirebaseUser?) {
    try {
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        val token = if (task.isSuccessful) task.result else {
          context.getSharedPreferences(NutrolixFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(NutrolixFirebaseMessagingService.KEY_FCM_TOKEN, null)
        }
        if (!token.isNullOrBlank()) {
          context.getSharedPreferences(NutrolixFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putString(NutrolixFirebaseMessagingService.KEY_FCM_TOKEN, token).apply()

          val (resolvedUid, resolvedPhone) = resolveCustomerIdentity(user)
          val fcmPrefs = context.getSharedPreferences(NutrolixFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
          val deviceId = fcmPrefs.getString("device_id", null) ?: java.util.UUID.randomUUID().toString().also {
            fcmPrefs.edit().putString("device_id", it).apply()
          }
          coroutineScope.launch(Dispatchers.IO) {
            if (resolvedUid.isNotBlank()) {
              try {
                firestoreService.saveFcmToken(
                  uid = resolvedUid,
                  token = token,
                  phone = resolvedPhone,
                  email = user?.email ?: ""
                )
              } catch (_: Throwable) {}
            }
            try {
              val idToken = try {
                val cur = user ?: FirebaseAuth.getInstance().currentUser
                if (cur != null) com.google.android.gms.tasks.Tasks.await(cur.getIdToken(false)).token ?: "" else ""
              } catch (_: Throwable) { "" }

              val endpoint = MainActivity.LIVE_SERVER_URL.trimEnd('/') + "/api/notifications/register-token"
              val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10000
                readTimeout = 10000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                if (idToken.isNotBlank()) {
                  setRequestProperty("Authorization", "Bearer $idToken")
                }
              }
              val payload = JSONObject().apply {
                put("uid", resolvedUid)
                put("deviceId", deviceId)
                put("fcmToken", token)
                put("token", token)
                put("customerPhone", resolvedPhone)
                put("customerEmail", user?.email ?: "")
                put("platform", "android-apk")
              }
              conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
              val responseCode = conn.responseCode
              android.util.Log.i("NutrolixFCM", "Token registration HTTP $responseCode (uid=$resolvedUid)")
              conn.disconnect()
            } catch (e: Exception) {
              android.util.Log.w("NutrolixFCM", "Server token registration failed: ${e.message}")
            }
          }
          activity?.runOnUiThread {
            val escaped = JSONObject.quote(token)
            webViewInstance?.evaluateJavascript(
              "if (typeof window.onNativeFcmToken === 'function') { window.onNativeFcmToken($escaped); }",
              null
            )
          }
        }
      }
    } catch (_: Throwable) {}
  }

  LaunchedEffect(triggerFcmSyncAfterPermission) {
    if (triggerFcmSyncAfterPermission > 0) {
      try {
        fetchAndSyncFcmToken(FirebaseAuth.getInstance().currentUser)
      } catch (_: Throwable) {}
    }
  }

  var launchStage by remember {
    mutableStateOf(
      if (!deepLinkUrl.isNullOrBlank() && NutrolixOnboardingPrefs.isCompleted(context)) {
        NutrolixLaunchStage.MAIN
      } else {
        NutrolixLaunchStage.SPLASH
      }
    )
  }
  var hasRequestedNotifPermission by remember { mutableStateOf(false) }
  val hostView = LocalView.current

  SideEffect {
    val window = activity?.window
    if (window != null) {
      val controller = WindowCompat.getInsetsController(window, hostView)
      val useLightBars = launchStage == NutrolixLaunchStage.MAIN
      controller.isAppearanceLightStatusBars = useLightBars
      controller.isAppearanceLightNavigationBars = useLightBars
    }
  }

  LaunchedEffect(Unit) {
    try {
      fetchAndSyncFcmToken(FirebaseAuth.getInstance().currentUser)
    } catch (_: Throwable) {}
  }

  LaunchedEffect(launchStage) {
    if (launchStage == NutrolixLaunchStage.MAIN && !hasRequestedNotifPermission) {
      hasRequestedNotifPermission = true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
      }
    }
  }

  // Deep-link handling when Customer taps an FCM notification
  LaunchedEffect(deepLinkUrl, webViewInstance) {
    if (!deepLinkUrl.isNullOrBlank() && webViewInstance != null) {
      if (NutrolixOnboardingPrefs.isCompleted(context)) {
        launchStage = NutrolixLaunchStage.MAIN
      }
      webViewInstance?.loadUrl(deepLinkUrl)
      onDeepLinkConsumed()
    }
  }

  // Foreground FCM push receiver -> sends in-app clickable notification toast to JS
  DisposableEffect(context) {
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        if (intent?.action != NutrolixFirebaseMessagingService.ACTION_ORDER_PUSH_RECEIVED) return
        val payload = JSONObject().apply {
          put("title", intent.getStringExtra("title") ?: "Nutrolix Order Update")
          put("body", intent.getStringExtra("body") ?: "")
          put("orderId", intent.getStringExtra("order_id") ?: "")
          put("status", intent.getStringExtra("status") ?: "")
          put("url", intent.getStringExtra("open_url") ?: "/orders.html")
        }.toString()
        val quoted = JSONObject.quote(payload)
        activity?.runOnUiThread {
          webViewInstance?.evaluateJavascript(
            "if (typeof window.onNativeOrderPushReceived === 'function') { window.onNativeOrderPushReceived(JSON.parse($quoted)); }",
            null
          )
        }
      }
    }
    val filter = IntentFilter(NutrolixFirebaseMessagingService.ACTION_ORDER_PUSH_RECEIVED)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("DEPRECATION")
      context.registerReceiver(receiver, filter)
    }
    onDispose {
      try { context.unregisterReceiver(receiver) } catch (_: Exception) {}
    }
  }

  BackHandler(enabled = launchStage == NutrolixLaunchStage.MAIN) {
    if (webViewInstance?.canGoBack() == true) {
      webViewInstance?.goBack()
    } else {
      val currentTime = System.currentTimeMillis()
      if (currentTime - lastBackPressTime < 2000) {
        activity?.finish()
      } else {
        lastBackPressTime = currentTime
        Toast.makeText(context, "Press back again to exit Nutrolix", Toast.LENGTH_SHORT).show()
      }
    }
  }

  Box(modifier = Modifier.fillMaxSize()) {
    Scaffold(
      contentWindowInsets = WindowInsets.statusBars
    ) { innerPadding ->
      Box(
        modifier = Modifier
          .fillMaxSize()
          .padding(innerPadding)
          .background(Color.White)
      ) {
        AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
          var ptrWrapper: PullToRefreshWebViewWrapper? = null
          var isUsingOfflineFallback = false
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
              useWideViewPort = true
              loadWithOverviewMode = true
              setSupportZoom(false)
              builtInZoomControls = false
              displayZoomControls = false
              // Always request current website assets; APK should not pin an old web build.
              cacheMode = WebSettings.LOAD_NO_CACHE
              mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
              userAgentString = settings.userAgentString + " NutrolixApp/2.0.0"
            }

            // Enable cookies & third-party cookies (required by PayU checkout, UPI collect, & bank 3DS pages)
            try {
              val cookieManager = CookieManager.getInstance()
              cookieManager.setAcceptCookie(true)
              cookieManager.setAcceptThirdPartyCookies(this, true)
            } catch (_: Throwable) {}

            addJavascriptInterface(object {
              @JavascriptInterface
              fun getAppVersion(): String = "2.0.0"

              @JavascriptInterface
              fun getAuthUserJson(): String {
                val u = try { FirebaseAuth.getInstance().currentUser } catch (_: Throwable) { null }
                if (u != null) {
                  val obj = firebaseUserToJson(u)
                  val (_, resolvedPhone) = resolveCustomerIdentity(u)
                  if (obj.optString("phone").isBlank() && resolvedPhone.isNotBlank()) {
                    obj.put("phone", resolvedPhone)
                    obj.put("verifiedPhone", resolvedPhone)
                  }
                  return obj.toString()
                }
                val (prefUid, prefPhone) = resolveCustomerIdentity(null)
                if (prefUid.isNotBlank() && prefPhone.length == 10) {
                  return JSONObject().apply {
                    put("uid", prefUid)
                    put("phone", prefPhone)
                    put("verifiedPhone", prefPhone)
                    put("name", "Nutrolix Customer")
                  }.toString()
                }
                return ""
              }

              @JavascriptInterface
              fun syncAuthSession(uid: String, verifiedPhone: String, customToken: String) {
                val digits = verifiedPhone.filter { it.isDigit() }.takeLast(10)
                val canonicalUid = if (digits.length == 10 && digits.first() in '6'..'9') {
                  "phone_$digits"
                } else {
                  uid.trim()
                }
                context.getSharedPreferences(MainActivity.PREFS_AUTH, Context.MODE_PRIVATE)
                  .edit()
                  .putString(MainActivity.KEY_AUTH_UID, canonicalUid)
                  .putString(MainActivity.KEY_AUTH_PHONE, digits)
                  .apply()

                if (customToken.isNotBlank()) {
                  try {
                    FirebaseAuth.getInstance().signInWithCustomToken(customToken)
                      .addOnCompleteListener {
                        fetchAndSyncFcmToken(FirebaseAuth.getInstance().currentUser)
                      }
                    return
                  } catch (_: Throwable) {}
                }
                fetchAndSyncFcmToken(try { FirebaseAuth.getInstance().currentUser } catch (_: Throwable) { null })
              }

              @JavascriptInterface
              fun startPhoneOtp(rawPhone: String, isResend: Boolean) {
                val act = activity ?: return
                act.runOnUiThread {
                  phoneAuthService.startPhoneOtp(act, rawPhone, isResend) { res ->
                    when (res) {
                      is PhoneOtpStartResult.CodeSent -> {
                        val payload = JSONObject().apply {
                          put("verificationId", res.verificationId)
                          put("phoneE164", res.phoneE164)
                        }.toString()
                        val quoted = JSONObject.quote(payload)
                        act.runOnUiThread {
                          webViewInstance?.evaluateJavascript(
                            "if (typeof window.onNativePhoneOtpSent === 'function') { window.onNativePhoneOtpSent(JSON.parse($quoted)); }",
                            null
                          )
                        }
                      }
                      is PhoneOtpStartResult.InstantVerified -> {
                        fetchAndSyncFcmToken(res.user)
                        val payload = firebaseUserToJson(res.user, res.linked, res.previousUid).toString()
                        val quoted = JSONObject.quote(payload)
                        act.runOnUiThread {
                          webViewInstance?.evaluateJavascript(
                            "if (typeof window.onNativePhoneAuthSuccess === 'function') { window.onNativePhoneAuthSuccess(JSON.parse($quoted)); }",
                            null
                          )
                        }
                      }
                      is PhoneOtpStartResult.Failure -> {
                        val payload = JSONObject().apply {
                          put("code", res.code)
                          put("message", res.message)
                        }.toString()
                        val quoted = JSONObject.quote(payload)
                        act.runOnUiThread {
                          webViewInstance?.evaluateJavascript(
                            "if (typeof window.onNativePhoneAuthError === 'function') { window.onNativePhoneAuthError(JSON.parse($quoted)); }",
                            null
                          )
                        }
                      }
                    }
                  }
                }
              }

              @JavascriptInterface
              fun verifyPhoneOtp(verificationId: String, otpCode: String) {
                coroutineScope.launch {
                  when (val res = phoneAuthService.verifyOtp(verificationId, otpCode)) {
                    is PhoneOtpVerifyResult.Success -> {
                      fetchAndSyncFcmToken(res.user)
                      val payload = firebaseUserToJson(res.user, res.linked, res.previousUid, res.collisionWarning).toString()
                      val quoted = JSONObject.quote(payload)
                      activity?.runOnUiThread {
                        webViewInstance?.evaluateJavascript(
                          "if (typeof window.onNativePhoneAuthSuccess === 'function') { window.onNativePhoneAuthSuccess(JSON.parse($quoted)); }",
                          null
                        )
                      }
                    }
                    is PhoneOtpVerifyResult.Failure -> {
                      val payload = JSONObject().apply {
                        put("code", res.code)
                        put("message", res.message)
                      }.toString()
                      val quoted = JSONObject.quote(payload)
                      activity?.runOnUiThread {
                        webViewInstance?.evaluateJavascript(
                          "if (typeof window.onNativePhoneAuthError === 'function') { window.onNativePhoneAuthError(JSON.parse($quoted)); }",
                          null
                        )
                      }
                    }
                  }
                }
              }

              @JavascriptInterface
              fun getFcmToken() {
                try {
                  FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                    val token = if (task.isSuccessful) task.result else {
                      context.getSharedPreferences(NutrolixFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                        .getString(NutrolixFirebaseMessagingService.KEY_FCM_TOKEN, "") ?: ""
                    }
                    if (!token.isNullOrBlank()) {
                      val user = try { FirebaseAuth.getInstance().currentUser } catch (_: Throwable) { null }
                      val (resolvedUid, resolvedPhone) = resolveCustomerIdentity(user)
                      if (resolvedUid.isNotBlank()) {
                        coroutineScope.launch(Dispatchers.IO) {
                          firestoreService.saveFcmToken(resolvedUid, token, resolvedPhone, user?.email ?: "")
                        }
                      }
                      val quoted = JSONObject.quote(token)
                      activity?.runOnUiThread {
                        webViewInstance?.evaluateJavascript(
                          "if (typeof window.onNativeFcmToken === 'function') { window.onNativeFcmToken($quoted); }",
                          null
                        )
                      }
                    }
                  }
                } catch (_: Throwable) {}
              }

              @JavascriptInterface
              fun requestCurrentLocation() {
                val dispatchLocationError: (String, String) -> Unit = { code, message ->
                  val payload = JSONObject().apply {
                    put("code", code)
                    put("message", message)
                  }.toString()
                  val quoted = JSONObject.quote(payload)
                  activity?.runOnUiThread {
                    webViewInstance?.evaluateJavascript(
                      "if (typeof window.onNativeLocationError === 'function') { window.onNativeLocationError(JSON.parse($quoted)); }",
                      null
                    )
                  }
                }

                val performLocationFetch: () -> Unit = {
                  coroutineScope.launch {
                    try {
                      val fusedClient = LocationServices.getFusedLocationProviderClient(context)
                      val freshLocation = withTimeoutOrNull(12_000L) {
                        suspendCancellableCoroutine<android.location.Location?> { cont ->
                          try {
                            val cts = CancellationTokenSource()
                            cont.invokeOnCancellation { cts.cancel() }
                            val currentReq = CurrentLocationRequest.Builder()
                              .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
                              .setGranularity(Granularity.GRANULARITY_FINE)
                              .setMaxUpdateAgeMillis(15_000L)
                              .setDurationMillis(9_000L)
                              .build()

                            fusedClient.getCurrentLocation(currentReq, cts.token)
                              .addOnSuccessListener { loc ->
                                if (loc != null && (!loc.hasAccuracy() || loc.accuracy <= 250f)) {
                                  if (cont.isActive) cont.resume(loc)
                                } else {
                                  // Request a single fresh GPS fix rather than trusting a stale cached city from hours ago
                                  val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000L)
                                    .setMaxUpdates(1)
                                    .setDurationMillis(7_000L)
                                    .build()
                                  val cb = object : LocationCallback() {
                                    override fun onLocationResult(res: LocationResult) {
                                      fusedClient.removeLocationUpdates(this)
                                      val l = res.lastLocation
                                      if (cont.isActive) cont.resume(l ?: loc)
                                    }
                                  }
                                  try {
                                    fusedClient.requestLocationUpdates(req, cb, Looper.getMainLooper())
                                    cont.invokeOnCancellation {
                                      try { fusedClient.removeLocationUpdates(cb) } catch (_: Exception) {}
                                    }
                                  } catch (_: Exception) {
                                    // Only accept lastLocation if fresh (<= 2 minutes) and reasonably accurate (<= 150m)
                                    fusedClient.lastLocation
                                      .addOnSuccessListener { lastLoc ->
                                        val isFresh = lastLoc != null &&
                                          (System.currentTimeMillis() - lastLoc.time) <= 120_000L &&
                                          (!lastLoc.hasAccuracy() || lastLoc.accuracy <= 150f)
                                        if (cont.isActive) cont.resume(if (isFresh) lastLoc else loc)
                                      }
                                      .addOnFailureListener {
                                        if (cont.isActive) cont.resume(loc)
                                      }
                                  }
                                }
                              }
                              .addOnFailureListener {
                                fusedClient.lastLocation
                                  .addOnSuccessListener { lastLoc ->
                                    val isFresh = lastLoc != null &&
                                      (System.currentTimeMillis() - lastLoc.time) <= 120_000L &&
                                      (!lastLoc.hasAccuracy() || lastLoc.accuracy <= 150f)
                                    if (cont.isActive) cont.resume(if (isFresh) lastLoc else null)
                                  }
                                  .addOnFailureListener {
                                    if (cont.isActive) cont.resume(null)
                                  }
                              }
                          } catch (_: Exception) {
                            if (cont.isActive) cont.resume(null)
                          }
                        }
                      }

                      if (freshLocation == null) {
                        dispatchLocationError("GPS_UNAVAILABLE", "GPS is off or signal unavailable. Please enable location or enter PIN code manually.")
                        return@launch
                      }

                      val lat = freshLocation.latitude
                      val lon = freshLocation.longitude
                      val fallbackGeo = withContext(Dispatchers.IO) {
                        val out = JSONObject()
                        try {
                          if (Geocoder.isPresent()) {
                            val geocoder = Geocoder(context, Locale("en", "IN"))
                            val addresses: List<android.location.Address>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                              withTimeoutOrNull(5_000L) {
                                suspendCancellableCoroutine { geoCont ->
                                  try {
                                    geocoder.getFromLocation(lat, lon, 5, object : Geocoder.GeocodeListener {
                                      override fun onGeocode(results: MutableList<android.location.Address>) {
                                        if (geoCont.isActive) geoCont.resume(results)
                                      }
                                      override fun onError(errorMessage: String?) {
                                        if (geoCont.isActive) geoCont.resume(emptyList())
                                      }
                                    })
                                  } catch (_: Exception) {
                                    if (geoCont.isActive) geoCont.resume(emptyList())
                                  }
                                }
                              }
                            } else {
                              @Suppress("DEPRECATION")
                              geocoder.getFromLocation(lat, lon, 5)
                            }

                            // Pick the best candidate that has a valid 6-digit Indian PIN and avoids bare Plus Codes (e.g. 24G5+3X)
                            val isPlusCode: (String?) -> Boolean = { s ->
                              val t = s?.trim().orEmpty()
                              t.isEmpty() || Regex("^[23456789CFGHJMPQRVWX]{4,8}\\+[23456789CFGHJMPQRVWX]{2,3}$", RegexOption.IGNORE_CASE).matches(t)
                            }
                            val validPinRegex = Regex("^[1-9][0-9]{5}$")
                            val list = addresses.orEmpty()
                            val addr = list.firstOrNull { a ->
                              validPinRegex.matches((a.postalCode ?: "").filter { it.isDigit() }) && !isPlusCode(a.thoroughfare ?: a.subLocality)
                            } ?: list.firstOrNull { a ->
                              validPinRegex.matches((a.postalCode ?: "").filter { it.isDigit() })
                            } ?: list.firstOrNull()

                            if (addr != null) {
                              val cleanPin = (addr.postalCode ?: "").filter { it.isDigit() }.take(6)
                              out.put("pincode", cleanPin)
                              out.put("neighborhood", addr.subLocality ?: "")
                              out.put("locality", addr.locality ?: "")
                              out.put("district", addr.subAdminArea ?: "")
                              val locality = listOfNotNull(addr.subLocality, addr.locality ?: addr.subAdminArea)
                                .filter { it.isNotBlank() && !isPlusCode(it) }
                                .distinct()
                                .joinToString(", ")
                              out.put("city", locality)
                              out.put("state", addr.adminArea ?: "")
                              val rawLine = addr.getAddressLine(0) ?: ""
                              // Strip leading Google Plus Code token (e.g. "24G5+3X, ") from formattedAddress
                              val cleanLine = rawLine.replace(Regex("^[23456789CFGHJMPQRVWX]{4,8}\\+[23456789CFGHJMPQRVWX]{2,3},?\\s*", RegexOption.IGNORE_CASE), "").trim()
                              out.put("formattedAddress", cleanLine)
                            }
                          }
                        } catch (_: Exception) {}
                        out
                      }

                      val payload = JSONObject().apply {
                        put("lat", lat)
                        put("lon", lon)
                        put("accuracy", if (freshLocation.hasAccuracy()) freshLocation.accuracy.toDouble() else -1.0)
                        put("nativeGeocoder", fallbackGeo)
                      }.toString()
                      val quoted = JSONObject.quote(payload)
                      activity?.runOnUiThread {
                        webViewInstance?.evaluateJavascript(
                          "if (typeof window.onNativeLocationSuccess === 'function') { window.onNativeLocationSuccess(JSON.parse($quoted)); }",
                          null
                        )
                      }
                    } catch (e: Exception) {
                      dispatchLocationError("LOCATION_ERROR", e.localizedMessage ?: "Failed to read device location.")
                    }
                  }
                }

                activity?.runOnUiThread {
                  if (hasLocationPermission()) {
                    performLocationFetch()
                  } else {
                    pendingLocationCallback = { granted ->
                      if (granted) {
                        performLocationFetch()
                      } else {
                        dispatchLocationError("PERMISSION_DENIED", "Location permission was denied. Please enter PIN code and address manually.")
                      }
                    }
                    locationPermissionLauncher.launch(
                      arrayOf(
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                      )
                    )
                  }
                }
              }

              @JavascriptInterface
              fun signOut() {
                try {
                  context.getSharedPreferences(MainActivity.PREFS_AUTH, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .apply()
                  FirebaseAuth.getInstance().signOut()
                } catch (_: Throwable) {}
              }
            }, "AndroidNative")

            webChromeClient = object : WebChromeClient() {
              override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
              ): Boolean {
                return if (filePathCallback != null && fileChooserParams != null) {
                  onOpenFileChooser(filePathCallback, fileChooserParams)
                } else false
              }

              override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
              ) {
                if (hasLocationPermission()) {
                  callback?.invoke(origin, true, false)
                } else {
                  pendingWebGeolocationRequest = origin to callback
                  locationPermissionLauncher.launch(
                    arrayOf(
                      Manifest.permission.ACCESS_FINE_LOCATION,
                      Manifest.permission.ACCESS_COARSE_LOCATION
                    )
                  )
                }
              }
            }

            webViewClient = object : WebViewClient() {
              override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?
              ): Boolean {
                try {
                  view?.let {
                    (it.parent as? ViewGroup)?.removeView(it)
                    it.destroy()
                  }
                } catch (_: Exception) {}
                return true
              }

              override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                ptrWrapper?.finishRefreshing()
                if (Uri.parse(url ?: "").host.equals(Uri.parse(MainActivity.LIVE_SERVER_URL).host, ignoreCase = true)) {
                  isUsingOfflineFallback = false
                }
                view?.evaluateJavascript("window.__nutrolixNativePtr = true;", null)
              }

              override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
              ): Boolean {
                val url = request?.url?.toString() ?: return false
                val lowerUrl = url.lowercase(Locale.ROOT)

                // Handle ALL Indian UPI / Payment deep-link URL schemes cleanly (GPay, PhonePe, Paytm, BHIM, CRED, Amazon Pay, etc.)
                val upiSchemes = listOf(
                  "upi://", "tez://", "gpay://", "phonepe://", "ppe://",
                  "paytmmp://", "bhim://", "credpay://", "amazonpay://",
                  "mobikwik://", "freecharge://", "payzapp://", "icici://",
                  "sbiyono://", "whatsapp://pay"
                )
                if (upiSchemes.any { lowerUrl.startsWith(it) }) {
                  try {
                    val upiIntent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                      flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    ctx.startActivity(upiIntent)
                  } catch (_: ActivityNotFoundException) {
                    // If a specific app scheme (e.g., phonepe://) is not installed, fall back to a generic upi:// chooser if query contains pa=
                    val query = Uri.parse(url).encodedQuery
                    if (!query.isNullOrBlank() && query.contains("pa=", ignoreCase = true) && !lowerUrl.startsWith("upi://")) {
                      try {
                        val genericUpi = Intent(Intent.ACTION_VIEW, Uri.parse("upi://pay?$query")).apply {
                          flags = Intent.FLAG_ACTIVITY_NEW_TASK
                        }
                        ctx.startActivity(Intent.createChooser(genericUpi, "Pay with UPI").apply {
                          flags = Intent.FLAG_ACTIVITY_NEW_TASK
                        })
                      } catch (_: Exception) {
                        Toast.makeText(ctx, "No UPI app found. Please pay using UPI ID or Card.", Toast.LENGTH_LONG).show()
                      }
                    } else {
                      Toast.makeText(ctx, "No UPI app found. Please pay using UPI ID or Card.", Toast.LENGTH_LONG).show()
                    }
                  } catch (_: Exception) {
                    Toast.makeText(ctx, "Unable to open UPI app. Please try entering your UPI ID.", Toast.LENGTH_SHORT).show()
                  }
                  return true
                }

                if (lowerUrl.startsWith("intent://")) {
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
                    } catch (_: ActivityNotFoundException) {
                      // 1. If this is a UPI intent whose specific app package is not installed, open generic UPI chooser
                      val dataUri = intent.data
                      if (dataUri != null && (dataUri.scheme.equals("upi", ignoreCase = true) ||
                          (dataUri.encodedQuery?.contains("pa=", ignoreCase = true) == true))
                      ) {
                        try {
                          val genericUpi = Intent(Intent.ACTION_VIEW, Uri.parse("upi://pay?${dataUri.encodedQuery ?: ""}")).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK
                          }
                          ctx.startActivity(Intent.createChooser(genericUpi, "Pay with UPI").apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK
                          })
                          return true
                        } catch (_: Exception) {}
                      }
                      // 2. Otherwise check safe https/http browser_fallback_url
                      val fallbackUrl = intent.getStringExtra("browser_fallback_url")
                      if (!fallbackUrl.isNullOrBlank() &&
                        (fallbackUrl.startsWith("https://", ignoreCase = true) || fallbackUrl.startsWith("http://", ignoreCase = true))
                      ) {
                        view?.loadUrl(fallbackUrl)
                        return true
                      }
                      Toast.makeText(ctx, "Requested app is not installed on this device.", Toast.LENGTH_SHORT).show()
                      return true
                    }
                  } catch (_: Exception) {
                    return true
                  }
                }

                if (lowerUrl.startsWith("tel:") || lowerUrl.startsWith("mailto:") ||
                  lowerUrl.startsWith("geo:") || lowerUrl.contains("google.com/maps") ||
                  lowerUrl.contains("maps.google.com") || lowerUrl.contains("maps.app.goo.gl") ||
                  lowerUrl.startsWith("whatsapp:") || lowerUrl.contains("wa.me") ||
                  lowerUrl.contains("share.google") || lowerUrl.contains("instagram.com") ||
                  lowerUrl.contains("facebook.com") || lowerUrl.contains("youtube.com")
                ) {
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

                if (url.endsWith(".apk") || url.endsWith(".pdf")) {
                  try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                      flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    }
                    ctx.startActivity(intent)
                    return true
                  } catch (_: Exception) {
                    return false
                  }
                }

                // Offline local asset fallback navigation routing only when running from file://
                if (url.startsWith("file://")) {
                  val parsedFileUri = Uri.parse(url)
                  val filePath = parsedFileUri.path ?: ""
                  val query = parsedFileUri.query
                  val suffix = if (!query.isNullOrBlank()) "?$query" else ""
                  val trackTail = when {
                    filePath.startsWith("/tracking/") -> filePath.removePrefix("/tracking/").trim('/')
                    filePath.startsWith("/track/") -> filePath.removePrefix("/track/").trim('/')
                    else -> ""
                  }
                  val trackSuffix = if (trackTail.isNotBlank()) {
                    "?slug=${Uri.encode(trackTail)}" + if (!query.isNullOrBlank()) "&$query" else ""
                  } else {
                    suffix
                  }
                  val mapped = when {
                    url == "file:///" || url == "file:///android_asset/web/" || url.endsWith("/index.html") || url.endsWith("/#") -> MainActivity.PRIMARY_APP_URL
                    url.startsWith("file:///track") -> "file:///android_asset/web/track.html$trackSuffix"
                    url.startsWith("file:///food") -> "file:///android_asset/web/food.html$suffix"
                    url.startsWith("file:///shop") -> "file:///android_asset/web/shop.html$suffix"
                    url.startsWith("file:///cart") -> "file:///android_asset/web/cart.html$suffix"
                    url.startsWith("file:///orders") -> "file:///android_asset/web/orders.html$suffix"
                    url.startsWith("file:///account") -> "file:///android_asset/web/account.html$suffix"
                    url.startsWith("file:///blogs") -> "file:///android_asset/web/blogs.html$suffix"
                    url.startsWith("file:///about") -> "file:///android_asset/web/about.html$suffix"
                    url.startsWith("file:///contact") -> "file:///android_asset/web/contact.html$suffix"
                    url.startsWith("file:///faqs") -> "file:///android_asset/web/faqs.html$suffix"
                    url.startsWith("file:///shipping") -> "file:///android_asset/web/shipping.html$suffix"
                    url.startsWith("file:///refund") -> "file:///android_asset/web/refund.html$suffix"
                    url.startsWith("file:///cancellation") -> "file:///android_asset/web/cancellation.html$suffix"
                    url.startsWith("file:///terms") -> "file:///android_asset/web/terms.html$suffix"
                    url.startsWith("file:///privacy") -> "file:///android_asset/web/privacy.html$suffix"
                    url.startsWith("file:///product") -> "file:///android_asset/web/product.html$suffix"
                    else -> null
                  }
                  if (mapped != null && mapped != url) {
                    view?.loadUrl(mapped)
                    return true
                  }
                }

                return false
              }

              override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
              ) {
                if (request?.isForMainFrame == true) {
                  ptrWrapper?.finishRefreshing()
                  val errorCode = error?.errorCode
                  val isConnectivityFailure =
                    errorCode == WebViewClient.ERROR_HOST_LOOKUP ||
                    errorCode == WebViewClient.ERROR_CONNECT ||
                    errorCode == WebViewClient.ERROR_TIMEOUT ||
                    errorCode == WebViewClient.ERROR_IO
                  val liveHost = Uri.parse(MainActivity.LIVE_SERVER_URL).host
                  val failedHost = request.url?.host
                  if (isConnectivityFailure &&
                    failedHost.equals(liveHost, ignoreCase = true) &&
                    !isUsingOfflineFallback
                  ) {
                    isUsingOfflineFallback = true
                    view?.loadUrl(MainActivity.PRIMARY_APP_URL)
                  }
                }
              }
            }
          }
          PullToRefreshWebViewWrapper(ctx, webView) { wv ->
            val currentUrl = (wv.url ?: "").lowercase(Locale.ROOT)
            // NEVER reload an active PayU / bank payment page via pull-to-refresh (reloading re-POSTs the same txnid!)
            if (currentUrl.contains("payu.in") || currentUrl.contains("payubiz") ||
              currentUrl.contains("/_payment") || currentUrl.contains("npci") ||
              currentUrl.contains("billdesk") || currentUrl.contains("razorpay")
            ) {
              ptrWrapper?.finishRefreshing()
              return@PullToRefreshWebViewWrapper
            }
            wv.clearCache(true)
            if (isUsingOfflineFallback) {
              isUsingOfflineFallback = false
              wv.loadUrl(MainActivity.LIVE_SERVER_URL)
            } else {
              wv.reload()
            }
          }.also {
            ptrWrapper = it
            webView.clearCache(true)
            webView.loadUrl(deepLinkUrl ?: MainActivity.LIVE_SERVER_URL)
            webViewInstance = webView
          }
        },
          update = { wrapper ->
            webViewInstance = wrapper.webView
          }
        )
      }
    }

    AnimatedVisibility(
      visible = launchStage == NutrolixLaunchStage.ONBOARDING,
      enter = fadeIn(animationSpec = tween(320)),
      exit = fadeOut(animationSpec = tween(360))
    ) {
      NutrolixOnboardingFlow(
        onComplete = {
          NutrolixOnboardingPrefs.markCompleted(context)
          launchStage = NutrolixLaunchStage.MAIN
        }
      )
    }

    AnimatedVisibility(
      visible = launchStage == NutrolixLaunchStage.SPLASH,
      enter = fadeIn(animationSpec = tween(180)),
      exit = fadeOut(animationSpec = tween(360))
    ) {
      NutrolixNativeSplashScreen(
        onSplashFinished = {
          launchStage = if (NutrolixOnboardingPrefs.isCompleted(context)) {
            NutrolixLaunchStage.MAIN
          } else {
            NutrolixLaunchStage.ONBOARDING
          }
        }
      )
    }
  }
}
