package com.margelo.nitro.app.t3voice

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/** Keeps the app, its microphone and its connection running while live voice or a call goes on in the background. */
class T3LiveCallService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
    val notifications = getSystemService(NotificationManager::class.java)
    notifications.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, title, NotificationManager.IMPORTANCE_LOW),
    )
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val mark = resources.getIdentifier("agent_activity_mark", "drawable", packageName)
    val notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(if (mark != 0) mark else applicationInfo.icon)
      .setContentTitle(title)
      .setContentText(intent?.getStringExtra(EXTRA_TEXT))
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setContentIntent(open)
      .setOngoing(true)
      .build()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    } else {
      0
    }
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    } catch (_: RuntimeException) {
      // Android refuses when the app already left the screen or lost the microphone permission.
      end()
      return START_NOT_STICKY
    }
    if (wakeLock == null) {
      wakeLock = getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3code:live-call")
        .apply {
          setReferenceCounted(false)
          @Suppress("WakelockTimeout")
          acquire()
        }
    }
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) = end()

  override fun onDestroy() {
    wakeLock?.release()
    wakeLock = null
    super.onDestroy()
  }

  private fun end() {
    val ended = onEnded
    onEnded = null
    ended?.invoke()
    stopSelf()
  }

  companion object {
    private const val CHANNEL_ID = "live-call"
    private const val NOTIFICATION_ID = 0x7433
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TEXT = "text"

    private var onEnded: (() -> Unit)? = null

    /** `onEnded` runs when the system or the user ends the call from outside the app. */
    fun start(context: Context, title: String, text: String, onEnded: () -> Unit) {
      this.onEnded = onEnded
      // startForegroundService would crash the app when the call stops before the service is up.
      context.startService(
        Intent(context, T3LiveCallService::class.java)
          .putExtra(EXTRA_TITLE, title)
          .putExtra(EXTRA_TEXT, text),
      )
    }

    fun stop(context: Context) {
      onEnded = null
      context.stopService(Intent(context, T3LiveCallService::class.java))
    }
  }
}
