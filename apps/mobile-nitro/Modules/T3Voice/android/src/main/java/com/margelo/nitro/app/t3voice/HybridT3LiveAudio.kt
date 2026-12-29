package com.margelo.nitro.app.t3voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal object ActiveCallAudio {
  @Volatile var sessionId: Int = AudioManager.AUDIO_SESSION_ID_GENERATE
}

class HybridT3LiveAudio : HybridT3LiveAudioSpec() {
  private val context: Context get() = AndroidHost.context.applicationContext
  private val manager: AudioManager
    get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private val main = Handler(Looper.getMainLooper())
  private val lock = ReentrantLock()
  private val wake = lock.newCondition()
  @Volatile private var paused = false
  @Volatile private var capture: Capture? = null
  private var callAudio: CallAudio? = null

  override fun start(
    options: LiveAudioOptions,
    onPcm: Callback<(samples: ArrayBuffer) -> Unit>,
    onInterrupted: Callback<(interrupted: Boolean) -> Unit>,
    onEnded: Callback<() -> Unit>,
  ): Promise<Unit> = Promise.async {
    withContext(Dispatchers.Main) {
      release()
      paused = false
      try {
        val end: () -> Unit = {
          release()
          onEnded.callAndForget()
        }
        T3LiveCallService.start(context, options.notificationTitle, options.notificationText, end)
        if (options.call) {
          callAudio = CallAudio(manager, options.allowBluetooth, end) { onInterrupted.callAndForget(it) }
        }
        capture = Capture(options, onPcm, onInterrupted, end).also { it.start() }
      } catch (error: Throwable) {
        release()
        throw error
      }
    }
  }

  override fun setPaused(paused: Boolean) {
    lock.withLock {
      this.paused = paused
      wake.signalAll()
    }
  }

  override fun stop(): Promise<Unit> = Promise.async {
    val stopping = capture
    capture = null
    stopping?.finish()
    withContext(Dispatchers.Main) { release() }
  }

  private fun release() {
    capture?.cancel()
    capture = null
    callAudio?.close()
    callAudio = null
    T3LiveCallService.stop(context)
  }

  private inner class Capture(
    private val options: LiveAudioOptions,
    private val onPcm: Callback<(samples: ArrayBuffer) -> Unit>,
    private val onInterrupted: Callback<(interrupted: Boolean) -> Unit>,
    private val onFailed: () -> Unit,
  ) {
    @Volatile private var running = true
    @Volatile private var silenced = false
    private var stoppedForPause = false
    private var recordingCallbackRegistered = false
    private val recorder = openRecorder(options)
    private val sessionId = recorder.audioSessionId
    private val effects = listOfNotNull(
      if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(sessionId) else null,
      if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(sessionId) else null,
    ).onEach { runCatching { it.enabled = true } }
    private val recordingCallback: AudioManager.AudioRecordingCallback? =
      if (!options.call && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        object : AudioManager.AudioRecordingCallback() {
          override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
            handleRecordingConfigs(configs)
          }
        }
      } else {
        null
      }
    private val thread = Thread({ read() }, "t3-live-audio")

    private fun handleRecordingConfigs(configs: List<AudioRecordingConfiguration>) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
      val own = configs.firstOrNull { it.clientAudioSessionId == sessionId } ?: return
      val next = own.isClientSilenced
      val changed = lock.withLock {
        if (!running || stoppedForPause || next == silenced) {
          false
        } else {
          silenced = next
          true
        }
      }
      if (changed) {
        onInterrupted.callAndForget(next)
      }
    }

    fun start() {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        recordingCallback?.let {
          manager.registerAudioRecordingCallback(it, main)
          recordingCallbackRegistered = true
        }
      }
      if (!record()) {
        close()
        throw IllegalStateException("Could not start the microphone")
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && recordingCallback != null) {
        handleRecordingConfigs(manager.activeRecordingConfigurations)
      }
      if (options.call) ActiveCallAudio.sessionId = sessionId
      thread.start()
    }

    private fun record(): Boolean {
      recorder.startRecording()
      return recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING
    }

    fun cancel() {
      lock.withLock {
        running = false
        wake.signalAll()
      }
    }

    fun finish() {
      cancel()
      thread.join(1_000)
    }

    private fun read() {
      val pcm16 = ShortArray(FRAME_SAMPLES)
      val floats = FloatArray(FRAME_SAMPLES)
      try {
        while (running) {
          val shouldStop = !options.call && paused && !silenced && lock.withLock {
            if (paused && !silenced && running) {
              stoppedForPause = true
              true
            } else {
              false
            }
          }
          if (shouldStop) {
            recorder.stop()
            lock.withLock {
              while (paused && running) wake.await()
              stoppedForPause = false
            }
            if (running && !record()) return fail()
            continue
          }
          val count = recorder.read(pcm16, 0, pcm16.size, AudioRecord.READ_BLOCKING)
          if (count < 0) return fail()
          if (count == 0 || paused || silenced) continue
          for (index in 0 until count) {
            floats[index] = pcm16[index] / 32_768f
          }
          val bytes = ByteBuffer.allocateDirect(count * Float.SIZE_BYTES).order(ByteOrder.nativeOrder())
          bytes.asFloatBuffer().put(floats, 0, count)
          onPcm.callAndForget(ArrayBuffer.copy(bytes))
        }
      } finally {
        close()
      }
    }

    private fun fail() {
      main.post { if (capture === this) onFailed() }
    }

    private fun close() {
      cancel()
      if (recordingCallbackRegistered && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        recordingCallbackRegistered = false
        recordingCallback?.let { runCatching { manager.unregisterAudioRecordingCallback(it) } }
      }
      if (options.call && ActiveCallAudio.sessionId == sessionId) {
        ActiveCallAudio.sessionId = AudioManager.AUDIO_SESSION_ID_GENERATE
      }
      effects.forEach { runCatching { it.release() } }
      runCatching { recorder.stop() }
      recorder.release()
    }
  }

  @SuppressLint("MissingPermission")
  private fun openRecorder(options: LiveAudioOptions): AudioRecord {
    val minimum = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    val builder = AudioRecord.Builder()
      .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(SAMPLE_RATE)
          .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
          .build(),
      )
      .setBufferSizeInBytes(maxOf(minimum, SAMPLE_RATE / 4 * Short.SIZE_BYTES))
    if (!options.call && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      // This source otherwise silences every other app's recording while live voice runs behind it.
      builder.setPrivacySensitive(false)
    }
    val recorder = builder.build()
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
      recorder.release()
      throw IllegalStateException("Could not initialize the microphone")
    }
    if (!options.call) {
      options.inputUid.toIntOrNull()?.let { uid ->
        manager.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.id == uid }?.let {
          recorder.preferredDevice = it
        }
      }
    }
    return recorder
  }

  companion object : HybridT3LiveAudioSpec.Companion {
    private const val SAMPLE_RATE = 16_000
    private const val FRAME_SAMPLES = 512

    override fun constructor() = HybridT3LiveAudio()
  }
}

/** Holds the phone's audio in call mode while replies play aloud. */
private class CallAudio(
  private val manager: AudioManager,
  private val allowBluetooth: Boolean,
  onLost: () -> Unit,
  onInterrupted: (Boolean) -> Unit,
) {
  private val handler = Handler(Looper.getMainLooper())
  private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build(),
    )
    .setOnAudioFocusChangeListener({ change ->
      when (change) {
        AudioManager.AUDIOFOCUS_GAIN -> onInterrupted(false)
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> onInterrupted(true)
        // Android never gives the audio back after this one.
        AudioManager.AUDIOFOCUS_LOSS -> onLost()
      }
    }, handler)
    .build()
  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = route()
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = route()
  }

  init {
    check(manager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      "Another app is using the audio"
    }
    manager.mode = AudioManager.MODE_IN_COMMUNICATION
    route()
    manager.registerAudioDeviceCallback(devices, handler)
  }

  fun close() {
    manager.unregisterAudioDeviceCallback(devices)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      manager.clearCommunicationDevice()
    } else {
      @Suppress("DEPRECATION")
      manager.isSpeakerphoneOn = false
    }
    manager.mode = AudioManager.MODE_NORMAL
    manager.abandonAudioFocusRequest(focus)
  }

  /** Call mode plays through the earpiece unless told otherwise. */
  private fun route() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val available = manager.availableCommunicationDevices
      val device = available.firstOrNull { it.type in WIRED_TYPES }
        ?: available.firstOrNull { allowBluetooth && it.type in BLUETOOTH_TYPES }
        ?: available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
      if (device != null && device.id != manager.communicationDevice?.id) {
        manager.setCommunicationDevice(device)
      }
    } else {
      val headset = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type in WIRED_TYPES }
      @Suppress("DEPRECATION")
      manager.isSpeakerphoneOn = !headset
    }
  }

  private companion object {
    val WIRED_TYPES = setOf(
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
    )
    val BLUETOOTH_TYPES = setOf(
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_HEARING_AID,
    )
  }
}
