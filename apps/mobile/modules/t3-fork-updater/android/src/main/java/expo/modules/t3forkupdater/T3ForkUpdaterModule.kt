package expo.modules.t3forkupdater

import com.t3tools.forkupdater.ForkAndroidUpdater
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executors

private const val CONTEXT_UNAVAILABLE_DOWNLOAD_JSON =
  "{\"ok\":false,\"error\":\"Android context is unavailable.\"}"
private const val CONTEXT_UNAVAILABLE_INSTALL_JSON =
  "{\"status\":\"error\",\"message\":\"Android context is unavailable.\"}"

class T3ForkUpdaterModule : Module() {
  private val ioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "t3-fork-updater-io").apply { isDaemon = true }
  }

  override fun definition() = ModuleDefinition {
    Name("T3ForkUpdater")
    Events("onDownloadProgress")

    Function("getUpdateInfo") { repository: String, feedUrlOverride: String? ->
      val context = appContext.reactContext ?: return@Function ""
      ForkAndroidUpdater.getUpdateInfoJson(context, repository, feedUrlOverride)
    }

    Function("openUnknownAppSourcesSettings") {
      val context = appContext.reactContext ?: return@Function false
      ForkAndroidUpdater.openUnknownAppSourcesSettings(context, appContext.currentActivity)
    }

    AsyncFunction("downloadApk") {
        url: String,
        sha256: String,
        versionCode: Double,
        promise: Promise
      ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(CONTEXT_UNAVAILABLE_DOWNLOAD_JSON)
        return@AsyncFunction
      }
      ioExecutor.execute {
        promise.resolve(
          ForkAndroidUpdater.downloadApkJson(
            context,
            url,
            sha256,
            versionCode.toLong(),
          ) { fraction ->
            runCatching { sendEvent("onDownloadProgress", mapOf("fraction" to fraction)) }
          },
        )
      }
    }

    AsyncFunction("installApk") {
        cachedPath: String,
        sha256: String,
        allowUserPrompt: Boolean,
        promise: Promise
      ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(CONTEXT_UNAVAILABLE_INSTALL_JSON)
        return@AsyncFunction
      }
      ioExecutor.execute {
        promise.resolve(
          ForkAndroidUpdater.installApkJson(context, cachedPath, sha256, allowUserPrompt) {
            appContext.currentActivity
          },
        )
      }
    }
  }
}
