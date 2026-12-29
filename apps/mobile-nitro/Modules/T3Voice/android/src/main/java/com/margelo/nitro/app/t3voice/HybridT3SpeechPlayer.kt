package com.margelo.nitro.app.t3voice

import android.content.Context
import android.media.AudioManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.util.Locale
import kotlinx.coroutines.CompletableDeferred

/** Everything runs on the main thread, where ExoPlayer lives. */
class HybridT3SpeechPlayer : HybridT3SpeechPlayerSpec() {
  private val main = Handler(Looper.getMainLooper())
  private val loaded = CompletableDeferred<Unit>()
  private val finished = CompletableDeferred<Unit>()
  private var source: Source? = null
  private var stopped = false
  private var onPlayingState: Callback<(playing: Boolean) -> Unit>? = null
  private var lastPlaying = false
  @Volatile private var latestProgress = SpeechProgress(positionSeconds = 0.0, durationSeconds = 0.0)

  override fun loadUrl(url: String, rate: Double): Promise<Unit> =
    load { ExoSource(AndroidHost.context.applicationContext, url, rate.toFloat()) }

  override fun loadText(text: String, language: String, voice: String, rate: Double): Promise<Unit> =
    load { TextSource(AndroidHost.context.applicationContext, text, language, voice, rate.toFloat()) }

  override fun play(onPlayingState: Callback<(playing: Boolean) -> Unit>): Promise<Unit> {
    main.post {
      if (stopped) return@post
      this.onPlayingState = onPlayingState
      source?.play()
    }
    return Promise.async { finished.await() }
  }

  override fun pause() {
    main.post { source?.pause() }
  }

  override fun setRate(rate: Double) {
    main.post { source?.setRate(rate.toFloat()) }
  }

  override fun progress(): SpeechProgress {
    if (Looper.myLooper() == Looper.getMainLooper()) source?.let { latestProgress = it.progress() }
    return latestProgress
  }

  override fun stop() {
    main.post { settle(null) }
  }

  private fun load(create: () -> Source): Promise<Unit> {
    main.post {
      if (stopped) return@post
      runCatching { source = create() }.onFailure { settle(it) }
    }
    return Promise.async { loaded.await() }
  }

  private fun emitPlaying(playing: Boolean) {
    if (lastPlaying == playing) return
    lastPlaying = playing
    onPlayingState?.callAndForget(playing)
  }

  private fun settle(error: Throwable?) {
    if (stopped) return
    stopped = true
    emitPlaying(false)
    onPlayingState = null
    source?.let {
      latestProgress = it.progress()
      it.release()
    }
    source = null
    if (error == null) {
      loaded.complete(Unit)
      finished.complete(Unit)
    } else {
      loaded.completeExceptionally(error)
      finished.completeExceptionally(error)
    }
  }

  private interface Source {
    fun play()
    fun pause()
    fun setRate(rate: Float)
    fun progress(): SpeechProgress
    fun release()
  }

  @OptIn(UnstableApi::class)
  private inner class ExoSource(
    context: Context,
    url: String,
    rate: Float,
    private val tempFile: File? = null,
  ) : Source {
    private val player = ExoPlayer.Builder(context)
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(C.USAGE_VOICE_COMMUNICATION)
          .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
          .build(),
        false,
      )
      .build()

    init {
      val callSessionId = ActiveCallAudio.sessionId
      if (callSessionId != AudioManager.AUDIO_SESSION_ID_GENERATE && callSessionId > 0) {
        player.setAudioSessionId(callSessionId)
      }
      player.addListener(object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
          if (state == Player.STATE_READY) loaded.complete(Unit)
          if (state == Player.STATE_ENDED) settle(null)
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
          if (!stopped) emitPlaying(isPlaying)
        }

        override fun onPlayerError(error: PlaybackException) = settle(error)
      })
      player.setPlaybackSpeed(rate)
      player.setMediaItem(MediaItem.fromUri(url))
      player.prepare()
    }

    override fun play() = player.play()
    override fun pause() = player.pause()
    override fun setRate(rate: Float) = player.setPlaybackSpeed(rate)
    override fun release() {
      player.release()
      tempFile?.delete()
    }
    override fun progress() = SpeechProgress(
      positionSeconds = player.currentPosition / 1_000.0,
      durationSeconds = if (player.duration == C.TIME_UNSET) 0.0 else player.duration / 1_000.0,
    )
  }

  private inner class TextSource(
    private val context: Context,
    private val text: String,
    language: String,
    voice: String,
    private var rate: Float,
  ) : Source {
    private var wanted = false
    private var tempFile: File? = null
    private var playback: ExoSource? = null
    private var speech: TextToSpeech? =
      TextToSpeech(context) { status -> main.post { onReady(status, language, voice) } }

    private fun onReady(status: Int, language: String, voice: String) {
      val tts = speech ?: return
      if (stopped) {
        shutdownTts()
        return
      }
      if (status != TextToSpeech.SUCCESS) {
        settle(IllegalStateException("The device has no speech engine."))
        return
      }
      val voiceApplied =
        if (voice.isNotEmpty()) {
          val selectedVoice =
            runCatching {
              tts.voices?.firstOrNull { it.name == voice && !it.isNetworkConnectionRequired }
            }.getOrNull()
          selectedVoice != null && tts.setVoice(selectedVoice) == TextToSpeech.SUCCESS
        } else {
          false
        }
      if (!voiceApplied && language.isNotEmpty()) {
        tts.language = Locale.forLanguageTag(language)
      }
      val file = runCatching { File.createTempFile("reply-", ".wav", context.cacheDir) }
        .getOrElse { error ->
          settle(error)
          return
        }
      tempFile = file
      tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        override fun onStart(id: String?) = Unit
        override fun onDone(id: String?) {
          if (id != UTTERANCE_ID) return
          main.post { onSynthesized(file) }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(id: String?) = fail(id)
        override fun onError(id: String?, errorCode: Int) = fail(id)

        private fun fail(id: String?) {
          if (id != UTTERANCE_ID) return
          main.post {
            if (!stopped) settle(IllegalStateException("The device could not speak the reply."))
          }
        }
      })
      if (tts.synthesizeToFile(text, Bundle(), file, UTTERANCE_ID) != TextToSpeech.SUCCESS) {
        settle(IllegalStateException("The device could not speak the reply."))
      }
    }

    private fun onSynthesized(file: File) {
      shutdownTts()
      if (stopped) {
        file.delete()
        return
      }
      if (!file.exists() || file.length() == 0L) {
        tempFile = null
        file.delete()
        settle(null)
        return
      }
      tempFile = null
      runCatching {
        val exo = ExoSource(context, Uri.fromFile(file).toString(), rate, file)
        playback = exo
        if (wanted) exo.play()
      }.onFailure { error ->
        file.delete()
        settle(error)
      }
    }

    private fun shutdownTts() {
      val tts = speech ?: return
      speech = null
      runCatching { tts.stop() }
      runCatching { tts.shutdown() }
    }

    override fun play() {
      wanted = true
      playback?.play()
    }

    override fun pause() {
      wanted = false
      playback?.pause()
    }

    override fun setRate(rate: Float) {
      this.rate = rate
      playback?.setRate(rate)
    }

    override fun release() {
      shutdownTts()
      playback?.release()
      playback = null
      tempFile?.delete()
      tempFile = null
    }

    override fun progress(): SpeechProgress =
      playback?.progress() ?: SpeechProgress(positionSeconds = 0.0, durationSeconds = 0.0)
  }

  companion object : HybridT3SpeechPlayerSpec.Companion {
    private const val UTTERANCE_ID = "reply"

    override fun constructor() = HybridT3SpeechPlayer()
  }
}
