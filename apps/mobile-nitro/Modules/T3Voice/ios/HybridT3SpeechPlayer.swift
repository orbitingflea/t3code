internal import AVFoundation
internal import Foundation
internal import NitroModules

final class HybridT3SpeechPlayer: HybridT3SpeechPlayerSpec {
  private let speech = SpeechPlayback()

  func loadUrl(url: String, rate: Double) throws -> any Promise<Void> {
    guard let parsed = URL(string: url) else { throw RuntimeError("Invalid speech URL") }
    return .async { try await self.speech.load(url: parsed, rate: Float(rate)) }
  }

  func loadText(text: String, language: String, rate: Double) throws -> any Promise<Void> {
    return .async { await self.speech.load(text: text, language: language, rate: Float(rate)) }
  }

  func play() throws -> any Promise<Void> {
    return .async { try await self.speech.play() }
  }

  func pause() throws {
    Task { @MainActor in self.speech.pause() }
  }

  func setRate(rate: Double) throws {
    Task { @MainActor in self.speech.setRate(Float(rate)) }
  }

  func progress() throws -> SpeechProgress {
    return MainActor.assumeIsolated { speech.progress() }
  }

  func stop() throws {
    Task { @MainActor in self.speech.settle(.success(())) }
  }
}

@MainActor
private final class SpeechPlayback: NSObject, AVSpeechSynthesizerDelegate {
  private var player: AVPlayer?
  private var synthesizer: AVSpeechSynthesizer?
  private var utterance: AVSpeechUtterance?
  private var spokenCharacters = 0
  private var rate: Float = 1
  private var failObserver: NSObjectProtocol?
  private var endObserver: NSObjectProtocol?
  private var statusObserver: NSKeyValueObservation?
  private var result: Result<Void, any Error>?
  private var waiters: [CheckedContinuation<Void, any Error>] = []

  nonisolated override init() { super.init() }

  func load(url: URL, rate: Float) async throws {
    // AVPlayer needs a finite file to play at a rate other than 1×.
    var source = url
    if rate != 1 {
      let (downloaded, _) = try await URLSession.shared.download(from: url)
      let file = FileManager.default.temporaryDirectory
        .appendingPathComponent("reply-\(UUID().uuidString)")
        .appendingPathExtension(url.pathExtension.isEmpty ? "wav" : url.pathExtension)
      try FileManager.default.moveItem(at: downloaded, to: file)
      source = file
    }
    guard result == nil else {
      if source.isFileURL { try? FileManager.default.removeItem(at: source) }
      return
    }
    let item = AVPlayerItem(url: source)
    item.audioTimePitchAlgorithm = .timeDomain
    let player = AVPlayer(playerItem: item)
    self.player = player
    self.rate = rate
    endObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
    ) { [weak self] _ in MainActor.assumeIsolated { self?.settle(.success(())) } }
    // The connection can drop partway through a streamed reply.
    failObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.settle(.failure(RuntimeError("Could not play the reply")))
      }
    }
    statusObserver = item.observe(\.status) { [weak self] item, _ in
      guard item.status == .failed else { return }
      let error = item.error ?? RuntimeError("Could not play the reply")
      Task { @MainActor in self?.settle(.failure(error)) }
    }
  }

  func load(text: String, language: String, rate: Float) {
    guard result == nil else { return }
    let utterance = AVSpeechUtterance(string: text)
    if !language.isEmpty { utterance.voice = AVSpeechSynthesisVoice(language: language) }
    utterance.rate = rate * AVSpeechUtteranceDefaultSpeechRate
    self.utterance = utterance
    let synthesizer = AVSpeechSynthesizer()
    synthesizer.usesApplicationAudioSession = true
    synthesizer.delegate = self
    self.synthesizer = synthesizer
  }

  func play() async throws {
    if let result { return try result.get() }
    if let player {
      player.playImmediately(atRate: rate)
    } else if let synthesizer, let utterance {
      if synthesizer.isPaused { synthesizer.continueSpeaking() } else if !synthesizer.isSpeaking {
        synthesizer.speak(utterance)
      }
    } else {
      throw RuntimeError("No speech is loaded")
    }
    try await withCheckedThrowingContinuation { waiters.append($0) }
  }

  func pause() {
    player?.pause()
    synthesizer?.pauseSpeaking(at: .word)
  }

  func setRate(_ rate: Float) {
    self.rate = rate
    if let player, player.rate != 0 { player.rate = rate }
  }

  func progress() -> SpeechProgress {
    if let utterance {
      return SpeechProgress(
        positionSeconds: Double(spokenCharacters),
        durationSeconds: Double(utterance.speechString.utf16.count))
    }
    let position = player?.currentTime().seconds ?? 0
    let duration = player?.currentItem?.duration.seconds ?? 0
    return SpeechProgress(
      positionSeconds: position.isFinite ? position : 0,
      durationSeconds: duration.isFinite ? duration : 0)
  }

  func settle(_ outcome: Result<Void, any Error>) {
    guard result == nil else { return }
    result = outcome
    player?.pause()
    synthesizer?.stopSpeaking(at: .immediate)
    if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
    endObserver = nil
    failObserver = nil
    statusObserver = nil
    if let file = (player?.currentItem?.asset as? AVURLAsset)?.url, file.isFileURL {
      try? FileManager.default.removeItem(at: file)
    }
    waiters.forEach { $0.resume(with: outcome) }
    waiters = []
  }

  nonisolated func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
  ) {
    Task { @MainActor in self.settle(.success(())) }
  }

  nonisolated func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString characterRange: NSRange,
    utterance: AVSpeechUtterance
  ) {
    Task { @MainActor in self.spokenCharacters = characterRange.location }
  }
}
