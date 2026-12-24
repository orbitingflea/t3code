package com.t3tools.forkupdater

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class ForkUpdateInstallReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    ForkAndroidUpdater.handleInstallBroadcast(context, intent)
  }
}
