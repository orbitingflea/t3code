package com.t3tools.forkupdater

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.IntentCompat
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import org.json.JSONObject

object ForkAndroidUpdater {
  private const val CACHE_DIR_NAME = "t3-fork-updates"
  private const val ACTION_INSTALL_RESULT = "com.t3tools.forkupdater.INSTALL_RESULT"
  private const val EXTRA_REQUEST_SESSION_ID = "t3_fork_request_session_id"
  private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")
  private val LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost")
  private val APK_FILENAME_REGEX = Regex("^update-(\\d+)\\.apk$")

  private data class PendingInstall(
    val allowUserPrompt: Boolean,
    val activityProvider: () -> Activity?,
    val future: CompletableFuture<Pair<String, String?>>,
  )

  private val pendingInstalls = ConcurrentHashMap<Int, PendingInstall>()

  fun getUpdateInfoJson(context: Context, repository: String, feedUrlOverride: String?): String {
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    val versionCode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode
      else @Suppress("DEPRECATION") info.versionCode.toLong()
    Thread { runCatching { cleanupStaleCachedApks(context, versionCode) } }.start()
    return JSONObject()
      .put("packageName", context.packageName)
      .put("versionName", info.versionName ?: "")
      .put("versionCode", versionCode)
      .put("repository", repository)
      .apply { if (!feedUrlOverride.isNullOrBlank()) put("feedUrlOverride", feedUrlOverride) }
      .put("canRequestPackageInstalls", canRequestPackageInstalls(context))
      .put("isSelfInstaller", isSelfInstallerOfRecord(context))
      .toString()
  }

  fun canRequestPackageInstalls(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

  fun isSelfInstallerOfRecord(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
    val source = runCatching { context.packageManager.getInstallSourceInfo(context.packageName) }.getOrNull()
      ?: return false
    return source.installingPackageName == context.packageName ||
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
        source.updateOwnerPackageName == context.packageName)
  }

  fun openUnknownAppSourcesSettings(context: Context, activity: Activity?): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
    return runCatching {
      if (activity != null) activity.startActivity(intent)
      else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      true
    }.getOrDefault(false)
  }

  fun downloadApkJson(
    context: Context,
    url: String,
    expectedSha256: String,
    versionCode: Long,
    onProgress: (Double) -> Unit,
  ): String {
    if (versionCode <= 0L || !SHA256_REGEX.matches(expectedSha256) || !isAllowedDownloadUrl(url)) {
      return errorJson("ok", false, "error", "Invalid update download parameters.")
    }
    val normalizedSha = expectedSha256.lowercase()
    val cacheDir = File(context.cacheDir, CACHE_DIR_NAME).apply { mkdirs() }
    val targetFile = File(cacheDir, "update-$versionCode.apk")
    if (targetFile.isFile && runCatching { computeFileSha256(targetFile) == normalizedSha }.getOrDefault(false)) {
      onProgress(1.0)
      return JSONObject().put("ok", true).put("cachedPath", targetFile.absolutePath).toString()
    }

    val tempFile = File(cacheDir, "update-$versionCode.apk.tmp.${System.nanoTime()}")
    return try {
      downloadToFile(url, url.startsWith("https://", ignoreCase = true), tempFile, onProgress)
      if (computeFileSha256(tempFile) != normalizedSha) {
        tempFile.delete()
        return errorJson("ok", false, "error", "Downloaded update failed checksum verification.")
      }
      if (targetFile.exists()) targetFile.delete()
      if (!tempFile.renameTo(targetFile)) {
        tempFile.copyTo(targetFile, overwrite = true)
        tempFile.delete()
      }
      cacheDir.listFiles()?.forEach { if (it != targetFile && it.isFile) it.delete() }
      onProgress(1.0)
      JSONObject().put("ok", true).put("cachedPath", targetFile.absolutePath).toString()
    } catch (error: Throwable) {
      tempFile.delete()
      errorJson("ok", false, "error", error.message ?: "Could not download the update.")
    }
  }

  fun installApkJson(
    context: Context,
    cachedPath: String,
    expectedSha256: String,
    allowUserPrompt: Boolean,
    activityProvider: () -> Activity?,
  ): String {
    if (!SHA256_REGEX.matches(expectedSha256)) return statusJson("error", "Invalid update checksum.")
    if (!canRequestPackageInstalls(context)) return statusJson("permission-required")
    val cacheRoot = File(context.cacheDir, CACHE_DIR_NAME).canonicalFile
    val apkFile = File(cachedPath).canonicalFile
    if (!apkFile.path.startsWith(cacheRoot.path + File.separator) || !apkFile.isFile) {
      return statusJson("error", "Cached update package is missing.")
    }
    if (runCatching { computeFileSha256(apkFile) }.getOrNull() != expectedSha256.lowercase()) {
      apkFile.delete()
      return statusJson("error", "Cached update failed checksum verification.")
    }

    val installer = context.packageManager.packageInstaller
    runCatching { installer.mySessions.filterNot { it.isActive }.forEach { runCatching { installer.abandonSession(it.sessionId) } } }

    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
      setAppPackageName(context.packageName)
      setSize(apkFile.length())
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) setInstallReason(PackageManager.INSTALL_REASON_USER)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        setPackageSource(PackageInstaller.PACKAGE_SOURCE_DOWNLOADED_FILE)
      }
    }

    var sessionId = -1
    var session: PackageInstaller.Session? = null
    val future = CompletableFuture<Pair<String, String?>>()
    try {
      sessionId = installer.createSession(params)
      pendingInstalls[sessionId] = PendingInstall(allowUserPrompt, activityProvider, future)
      session = installer.openSession(sessionId)
      FileInputStream(apkFile).use { input ->
        session.openWrite("base.apk", 0L, apkFile.length()).use { output ->
          input.copyTo(output, 64 * 1024)
          session.fsync(output)
        }
      }
      val callbackIntent = Intent(context, ForkUpdateInstallReceiver::class.java)
        .setAction(ACTION_INSTALL_RESULT)
        .putExtra(EXTRA_REQUEST_SESSION_ID, sessionId)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
      session.commit(PendingIntent.getBroadcast(context, sessionId, callbackIntent, flags).intentSender)
      session.close()
      session = null
    } catch (error: Throwable) {
      pendingInstalls.remove(sessionId)
      runCatching { session?.abandon() }
      runCatching { session?.close() }
      if (sessionId >= 0) runCatching { installer.abandonSession(sessionId) }
      return statusJson("error", error.message ?: "Could not start Android installer.")
    }

    val (status, message) = try {
      future.get(60L, TimeUnit.SECONDS)
    } catch (_: Throwable) {
      pendingInstalls.remove(sessionId)
      "error" to "Timed out waiting for Android installer."
    }
    return statusJson(status, message)
  }

  fun handleInstallBroadcast(context: Context, intent: Intent) {
    val sessionId = intent.getIntExtra(
      PackageInstaller.EXTRA_SESSION_ID,
      intent.getIntExtra(EXTRA_REQUEST_SESSION_ID, -1),
    )
    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
    val pending = pendingInstalls.remove(sessionId) ?: return

    when (status) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> {
        val confirmIntent = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
        if (pending.allowUserPrompt && confirmIntent != null) {
          val launched = runCatching {
            val activity = pending.activityProvider()
            if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
              activity.startActivity(confirmIntent)
            } else {
              context.startActivity(confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            true
          }.getOrDefault(false)
          if (launched) {
            pending.future.complete("pending-user-action" to null)
          } else {
            if (sessionId >= 0) runCatching { context.packageManager.packageInstaller.abandonSession(sessionId) }
            pending.future.complete("error" to "Could not open Android update confirmation.")
          }
        } else {
          if (sessionId >= 0) runCatching { context.packageManager.packageInstaller.abandonSession(sessionId) }
          pending.future.complete("pending-user-action" to "User confirmation required.")
        }
      }
      PackageInstaller.STATUS_SUCCESS -> pending.future.complete("success" to null)
      PackageInstaller.STATUS_FAILURE_ABORTED -> pending.future.complete("aborted" to statusMessage)
      else -> pending.future.complete(
        "error" to (statusMessage?.takeIf { it.isNotBlank() } ?: "Android installer failed (status $status)."),
      )
    }
  }

  private fun isAllowedDownloadUrl(rawUrl: String): Boolean {
    val parsed = runCatching { URI(rawUrl) }.getOrNull() ?: return false
    val scheme = parsed.scheme?.lowercase() ?: return false
    val host = parsed.host?.lowercase() ?: return false
    return scheme == "https" || (scheme == "http" && host in LOOPBACK_HOSTS)
  }

  private fun cleanupStaleCachedApks(context: Context, installedVersionCode: Long) {
    val dir = File(context.cacheDir, CACHE_DIR_NAME)
    if (!dir.isDirectory) return
    dir.listFiles()?.forEach { file ->
      if (!file.isFile) return@forEach
      val code = APK_FILENAME_REGEX.matchEntire(file.name)?.groupValues?.getOrNull(1)?.toLongOrNull()
      if (code == null || code <= installedVersionCode) file.delete()
    }
  }

  private fun downloadToFile(initialUrl: String, requireHttps: Boolean, destFile: File, onProgress: (Double) -> Unit) {
    var currentUrl = initialUrl
    var redirects = 0
    while (true) {
      val connection = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 15_000
        readTimeout = 30_000
        requestMethod = "GET"
      }
      try {
        val code = connection.responseCode
        if (code in 300..399) {
          val location = connection.getHeaderField("Location") ?: error("Redirect missing Location header.")
          if (redirects >= 5) error("Too many redirects while downloading update.")
          val nextUrl = URL(URL(currentUrl), location).toString()
          if ((requireHttps && !nextUrl.startsWith("https://", ignoreCase = true)) || !isAllowedDownloadUrl(nextUrl)) {
            error("Blocked unsupported redirect URL.")
          }
          currentUrl = nextUrl
          redirects += 1
          continue
        }
        if (code != HttpURLConnection.HTTP_OK) error("Download failed with HTTP $code.")
        val totalBytes = connection.contentLengthLong
        var readBytes = 0L
        var lastEmitMs = 0L
        connection.inputStream.use { input ->
          FileOutputStream(destFile).use { output ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
              val read = input.read(buffer)
              if (read <= 0) break
              output.write(buffer, 0, read)
              readBytes += read
              if (totalBytes > 0L) {
                val nowMs = SystemClock.elapsedRealtime()
                if (nowMs - lastEmitMs >= 150L) {
                  lastEmitMs = nowMs
                  onProgress((readBytes.toDouble() / totalBytes.toDouble()).coerceIn(0.0, 1.0))
                }
              }
            }
          }
        }
        if (readBytes <= 0L) error("Downloaded update file was empty.")
        return
      } finally {
        connection.disconnect()
      }
    }
  }

  private fun computeFileSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    FileInputStream(file).use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read <= 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun errorJson(k1: String, v1: Boolean, k2: String, v2: String): String =
    JSONObject().put(k1, v1).put(k2, v2).toString()

  private fun statusJson(status: String, message: String? = null): String =
    JSONObject().put("status", status).apply { if (!message.isNullOrBlank()) put("message", message) }.toString()
}
