package com.margelo.nitro.app.t3voice

import android.content.Context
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
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.util.Locale
import kotlinx.coroutines.CompletableDeferred

/** Everything runs on the main thread, where ExoPlayer lives. */
class HybridT3SpeechPlayer : HybridT3SpeechPlayerSpec() {
  private val main = Handler(Looper.getMainLooper())
  private val loaded = CompletableDeferred<Unit>()
  private val finished = CompletableDeferred<Unit>()
  private var source: Source? = null
  private var stopped = false
  @Volatile private var latestProgress = SpeechProgress(positionSeconds = 0.0, durationSeconds = 0.0)

  override fun loadUrl(url: String, rate: Double): Promise<Unit> =
    load { UrlSource(AndroidHost.context.applicationContext, url, rate.toFloat()) }

  override fun loadText(text: String, language: String, rate: Double): Promise<Unit> =
    load { TextSource(AndroidHost.context.applicationContext, text, language, rate.toFloat()) }

  override fun play(): Promise<Unit> {
    main.post { source?.play() }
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

  private fun settle(error: Throwable?) {
    if (stopped) return
    stopped = true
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
  private inner class UrlSource(context: Context, url: String, rate: Float) : Source {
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
      player.addListener(object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
          if (state == Player.STATE_READY) loaded.complete(Unit)
          if (state == Player.STATE_ENDED) settle(null)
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
    override fun release() = player.release()
    override fun progress() = SpeechProgress(
      positionSeconds = player.currentPosition / 1_000.0,
      durationSeconds = if (player.duration == C.TIME_UNSET) 0.0 else player.duration / 1_000.0,
    )
  }

  /** Android's speech engine cannot pause, so resuming starts again at the last word it reached. */
  private inner class TextSource(
    context: Context,
    private val text: String,
    language: String,
    private var rate: Float,
  ) : Source {
    private var offset = 0
    private var utterance = 0
    private var ready = false
    private var wanted = false
    private val speech: TextToSpeech = TextToSpeech(context) { status -> main.post { onReady(status, language) } }

    private fun onReady(status: Int, language: String) {
      if (stopped) return
      if (status != TextToSpeech.SUCCESS) {
        settle(IllegalStateException("The device has no speech engine."))
        return
      }
      if (language.isNotEmpty()) speech.language = Locale.forLanguageTag(language)
      speech.setAudioAttributes(
        android.media.AudioAttributes.Builder()
          .setUsage(android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      speech.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        private fun ifCurrent(id: String?, action: () -> Unit) {
          main.post { if (!stopped && id == utterance.toString()) action() }
        }

        override fun onStart(id: String?) = Unit
        override fun onDone(id: String?) = ifCurrent(id) { settle(null) }
        override fun onRangeStart(id: String?, start: Int, end: Int, frame: Int) =
          ifCurrent(id) { offset = spokenFrom + start }

        @Deprecated("Deprecated in Java")
        override fun onError(id: String?) = fail(id)
        override fun onError(id: String?, errorCode: Int) = fail(id)

        private fun fail(id: String?) =
          ifCurrent(id) { settle(IllegalStateException("The device could not speak the reply.")) }
      })
      ready = true
      loaded.complete(Unit)
      if (wanted) speak()
    }

    private var spokenFrom = 0

    private fun speak() {
      spokenFrom = offset
      speech.setSpeechRate(rate)
      val id = (++utterance).toString()
      if (speech.speak(text.substring(offset), TextToSpeech.QUEUE_FLUSH, Bundle(), id) != TextToSpeech.SUCCESS) {
        settle(IllegalStateException("The device could not speak the reply."))
      }
    }

    override fun play() {
      if (wanted) return
      wanted = true
      if (ready) speak()
    }

    override fun pause() {
      wanted = false
      utterance++
      speech.stop()
    }

    override fun setRate(rate: Float) {
      this.rate = rate
      if (wanted && ready) speak()
    }

    override fun release() = speech.shutdown()

    /** Characters stand in for time, which the speech engine does not report. */
    override fun progress() =
      SpeechProgress(positionSeconds = offset.toDouble(), durationSeconds = text.length.toDouble())
  }

  companion object : HybridT3SpeechPlayerSpec.Companion {
    override fun constructor() = HybridT3SpeechPlayer()
  }
}
