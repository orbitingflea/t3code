package com.margelo.nitro.app.t3uikit

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridWebView
private constructor(
  private val hostView: WebHostView,
  override val nativeState: ViewState,
) : HybridWebViewSpec(), NativeView, ViewOperations by nativeState {
  private var dirtySource = false

  override var source: WebViewSource? = null
    set(value) {
      if (field == value) return
      field = value
      dirtySource = true
    }

  override var allowedURLs: Array<String> = emptyArray()
    set(value) {
      field = value
      hostView.setAllowedURLs(value)
    }

  override var opensLinksExternally: Boolean = false
    set(value) {
      field = value
      hostView.opensLinksExternally = value
    }

  override var javaScriptEnabled: Boolean = true
    set(value) {
      field = value
      hostView.setJavaScriptEnabled(value)
    }

  override var ephemeral: Boolean = false
    set(value) {
      field = value
      hostView.setEphemeral(value)
    }

  override var nested: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.nested = value
    }

  override var scrollEnabled: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      hostView.scrollEnabled = value
    }

  override var injectedScript: String = ""
    set(value) {
      field = value
      hostView.injectedScript = value
    }

  override var mediaPlaybackRequiresUserAction: Boolean = true
    set(value) {
      field = value
      hostView.setMediaPlaybackRequiresUserAction(value)
    }

  override var allowsFullscreenVideo: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.allowsFullscreenVideo = value
    }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirtySource) return
    dirtySource = false
    val src = source ?: return
    hostView.load(src)
  }

  override fun postToPage(json: String) {
    hostView.postToPage(json)
  }

  override fun runScript(source: String) {
    hostView.runScript(source)
  }

  override fun setOnMessage(listener: Callback<(data: String) -> Unit>?) {
    hostView.onMessageListener = listener
  }

  override fun setOnLoadEnd(listener: Callback<(url: String) -> Unit>?) {
    hostView.onLoadEndListener = listener
  }

  override fun setOnLoadError(listener: Callback<(status: Double, description: String) -> Unit>?) {
    hostView.onLoadErrorListener = listener
  }

  override fun setOnTerminate(listener: Callback<() -> Unit>?) {
    hostView.onTerminateListener = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridWebViewSpec.Companion {
    override fun constructor(): HybridWebView {
      val host = WebHostView(AndroidHost.context)
      return HybridWebView(host, ViewState(host))
    }
  }
}

private class WebHostView(context: Context) : FrameLayout(context) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var webView: T3WebView? = null
  private var fullscreenVideo: FullscreenVideoChromeClient? = null
  private var allowedKeys: Set<String> = emptySet()
  private var javaScriptEnabled: Boolean = true
  private var ephemeral: Boolean = false
  private var mediaPlaybackRequiresUserAction: Boolean = true

  var opensLinksExternally: Boolean = false
  var injectedScript: String = ""
  var onMessageListener: Callback<(data: String) -> Unit>? = null
  var onLoadEndListener: Callback<(url: String) -> Unit>? = null
  var onLoadErrorListener: Callback<(status: Double, description: String) -> Unit>? = null
  var onTerminateListener: Callback<() -> Unit>? = null

  var nested: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      applyScrollStyle()
    }

  var scrollEnabled: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      applyScrollStyle()
    }

  var allowsFullscreenVideo: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      applyFullscreenVideo()
    }

  init {
    setBackgroundColor(Color.TRANSPARENT)
  }

  fun setAllowedURLs(urls: Array<String>) {
    allowedKeys = urls.mapTo(HashSet(urls.size)) { documentKey(it) }
  }

  @SuppressLint("SetJavaScriptEnabled")
  fun setJavaScriptEnabled(enabled: Boolean) {
    javaScriptEnabled = enabled
    webView?.settings?.javaScriptEnabled = enabled
  }

  fun setEphemeral(enabled: Boolean) {
    ephemeral = enabled
    val wv = webView ?: return
    wv.settings.domStorageEnabled = !enabled
    wv.settings.cacheMode = if (enabled) WebSettings.LOAD_NO_CACHE else WebSettings.LOAD_DEFAULT
  }

  fun setMediaPlaybackRequiresUserAction(required: Boolean) {
    mediaPlaybackRequiresUserAction = required
    webView?.settings?.mediaPlaybackRequiresUserGesture = required
  }

  fun load(src: WebViewSource) {
    val wv = webView ?: createWebView()
    val html = src.html
    val url = src.url
    when {
      html != null -> wv.loadDataWithBaseURL(src.baseURL ?: "about:blank", html, "text/html", "UTF-8", null)
      url != null -> wv.loadUrl(url)
      else -> wv.loadUrl("about:blank")
    }
  }

  fun postToPage(json: String) {
    mainHandler.post {
      val script = "window.dispatchEvent(new MessageEvent('message', { data: $json }));"
      webView?.evaluateJavascript(script, null)
    }
  }

  fun runScript(source: String) {
    mainHandler.post {
      webView?.evaluateJavascript(source, null)
    }
  }

  private inner class Bridge {
    @JavascriptInterface
    fun postMessage(data: String) {
      mainHandler.post { onMessageListener?.callAndForget(data) }
    }
  }

  // Created on first load so ephemeral profile and first-load settings are set before any WebView API call.
  @SuppressLint("SetJavaScriptEnabled")
  private fun createWebView(): T3WebView {
    val wv = T3WebView(context)
    if (ephemeral) {
      val isolated =
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
          runCatching {
            val profile = ProfileStore.getInstance().getOrCreateProfile(EPHEMERAL_PROFILE)
            profile.cookieManager.setAcceptCookie(false)
            profile.cookieManager.removeAllCookies(null)
            profile.webStorage.deleteAllData()
            WebViewCompat.setProfile(wv, EPHEMERAL_PROFILE)
            profile.cookieManager.setAcceptThirdPartyCookies(wv, false)
          }.isSuccess
        } else {
          false
        }
      if (!isolated) {
        runCatching { CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false) }
      }
    }
    wv.setBackgroundColor(Color.TRANSPARENT)
    wv.settings.apply {
      javaScriptEnabled = this@WebHostView.javaScriptEnabled
      domStorageEnabled = !this@WebHostView.ephemeral
      cacheMode = if (this@WebHostView.ephemeral) WebSettings.LOAD_NO_CACHE else WebSettings.LOAD_DEFAULT
      mediaPlaybackRequiresUserGesture = this@WebHostView.mediaPlaybackRequiresUserAction
      mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
      setSupportMultipleWindows(false)
      allowFileAccess = false
      allowContentAccess = false
    }
    if (javaScriptEnabled) {
      wv.addJavascriptInterface(Bridge(), "ReactNativeWebView")
    }
    wv.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        if (!request.isForMainFrame) return false
        val uri = request.url ?: return true
        val key = documentKey(uri.toString())
        if (key in allowedKeys) return false
        if (request.hasGesture()) {
          openExternally(uri)
        }
        return true
      }

      override fun onPageFinished(view: WebView, url: String?) {
        if (injectedScript.isNotEmpty() && javaScriptEnabled) {
          view.evaluateJavascript(injectedScript, null)
        }
        onLoadEndListener?.callAndForget(url ?: "")
      }

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
      ) {
        if (request.isForMainFrame) {
          onLoadErrorListener?.callAndForget(0.0, error.description?.toString() ?: "Load failed")
        }
      }

      override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
      ) {
        if (request.isForMainFrame) {
          onLoadErrorListener?.callAndForget(
            errorResponse.statusCode.toDouble(),
            errorResponse.reasonPhrase ?: "HTTP ${errorResponse.statusCode}",
          )
        }
      }

      override fun onRenderProcessGone(
        view: WebView,
        detail: RenderProcessGoneDetail,
      ): Boolean {
        mainHandler.post { onTerminateListener?.callAndForget() }
        return true
      }
    }
    addView(
      wv,
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    this.webView = wv
    applyScrollStyle()
    applyFullscreenVideo()
    return wv
  }

  private fun applyFullscreenVideo() {
    val wv = webView ?: return
    fullscreenVideo?.exit()
    fullscreenVideo = if (allowsFullscreenVideo) FullscreenVideoChromeClient(wv) else null
    wv.webChromeClient = fullscreenVideo
  }

  private fun applyScrollStyle() {
    val wv = webView ?: return
    wv.scrollingEnabled = scrollEnabled
    wv.isVerticalScrollBarEnabled = scrollEnabled && !nested
    wv.isHorizontalScrollBarEnabled = scrollEnabled && !nested
    wv.overScrollMode =
      if (nested || !scrollEnabled) View.OVER_SCROLL_NEVER else View.OVER_SCROLL_IF_CONTENT_SCROLLS
  }

  private fun openExternally(uri: Uri) {
    if (!opensLinksExternally) return
    val scheme = uri.scheme?.lowercase() ?: return
    if (scheme !in EXTERNAL_SCHEMES) return
    runCatching {
      val intent = Intent(Intent.ACTION_VIEW, uri).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
    }
  }

  companion object {
    private const val EPHEMERAL_PROFILE = "t3-ephemeral"
    private val EXTERNAL_SCHEMES = setOf("http", "https", "mailto")

    private fun documentKey(value: String): String {
      val uri = Uri.parse(value)
      if (!uri.isHierarchical) {
        return value.substringBefore('#')
      }
      val path = uri.encodedPath.orEmpty().let { raw ->
        var end = raw.length
        while (end > 0 && raw[end - 1] == '/') end--
        raw.substring(0, end)
      }
      return uri.buildUpon()
        .encodedPath(path.ifEmpty { null })
        .fragment(null)
        .build()
        .toString()
    }
  }
}

private class T3WebView(context: Context) : WebView(context) {
  var scrollingEnabled: Boolean = true
    set(value) {
      field = value
      if (!value && (scrollX != 0 || scrollY != 0)) {
        super.scrollTo(0, 0)
      }
    }

  override fun canScrollHorizontally(direction: Int): Boolean =
    scrollingEnabled && super.canScrollHorizontally(direction)

  override fun canScrollVertically(direction: Int): Boolean =
    scrollingEnabled && super.canScrollVertically(direction)

  override fun scrollTo(x: Int, y: Int) {
    if (!scrollingEnabled) {
      if (scrollX != 0 || scrollY != 0) super.scrollTo(0, 0)
      return
    }
    super.scrollTo(x, y)
  }

  override fun scrollBy(x: Int, y: Int) {
    if (!scrollingEnabled) return
    super.scrollBy(x, y)
  }

  override fun overScrollBy(
    deltaX: Int,
    deltaY: Int,
    scrollX: Int,
    scrollY: Int,
    scrollRangeX: Int,
    scrollRangeY: Int,
    maxOverScrollX: Int,
    maxOverScrollY: Int,
    isTouchEvent: Boolean,
  ): Boolean {
    if (!scrollingEnabled) return false
    return super.overScrollBy(
      deltaX,
      deltaY,
      scrollX,
      scrollY,
      scrollRangeX,
      scrollRangeY,
      maxOverScrollX,
      maxOverScrollY,
      isTouchEvent,
    )
  }

  override fun onOverScrolled(scrollX: Int, scrollY: Int, clampedX: Boolean, clampedY: Boolean) {
    if (!scrollingEnabled) return
    super.onOverScrolled(scrollX, scrollY, clampedX, clampedY)
  }

  override fun computeScroll() {
    if (!scrollingEnabled) return
    super.computeScroll()
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    val handled = super.onTouchEvent(event)
    if (!scrollingEnabled) {
      parent?.requestDisallowInterceptTouchEvent(false)
    }
    return handled
  }
}
