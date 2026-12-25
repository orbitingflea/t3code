internal import AVFoundation
internal import CoreMedia
internal import Foundation
internal import NitroModules
internal import UniformTypeIdentifiers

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
    try MainActor.assumeIsolated { try speech.play() }
    return .async { try await self.speech.finished() }
  }

  func pause() throws {
    MainActor.assumeIsolated { speech.pause() }
  }

  func setRate(rate: Double) throws {
    MainActor.assumeIsolated { speech.setRate(Float(rate)) }
  }

  func progress() throws -> SpeechProgress {
    return MainActor.assumeIsolated { speech.progress() }
  }

  func stop() throws {
    MainActor.assumeIsolated { speech.settle(.success(())) }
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
  private var download: Task<(URL, URLResponse), any Error>?
  private var downloaded: URL?
  private var ready = false
  private var loading: CheckedContinuation<Void, any Error>?
  private var result: Result<Void, any Error>?
  private var waiters: [CheckedContinuation<Void, any Error>] = []

  nonisolated override init() { super.init() }

  func load(url: URL, rate: Float) async throws {
    guard result == nil else { return }
    self.rate = rate
    // AVPlayer needs a finite file to play at a rate other than 1×.
    let source = rate == 1 ? url : try await downloadReply(from: url)
    guard let source, result == nil else { return }
    let item = AVPlayerItem(url: source)
    item.audioTimePitchAlgorithm = .timeDomain
    let player = AVPlayer(playerItem: item)
    self.player = player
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
    statusObserver = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
      switch item.status {
      case .readyToPlay:
        Task { @MainActor in self?.becomeReady() }
      case .failed:
        let error = item.error ?? RuntimeError("Could not play the reply")
        Task { @MainActor in self?.settle(.failure(error)) }
      default:
        break
      }
    }
    try await withCheckedThrowingContinuation { continuation in
      if let result {
        continuation.resume(with: result)
      } else if ready {
        continuation.resume()
      } else {
        loading = continuation
      }
    }
  }

  private func becomeReady() {
    ready = true
    loading?.resume()
    loading = nil
  }

  /// `nil` once the player was stopped.
  private func downloadReply(from url: URL) async throws -> URL? {
    let download = Task { try await URLSession.shared.download(from: url) }
    self.download = download
    do {
      let (temporary, response) = try await download.value
      // AVFoundation reads a local file's format from its extension.
      let type = response.mimeType.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension }
      let file = FileManager.default.temporaryDirectory
        .appendingPathComponent("reply-\(UUID().uuidString)")
        .appendingPathExtension(type ?? "mp3")
      try FileManager.default.moveItem(at: temporary, to: file)
      if result != nil {
        try? FileManager.default.removeItem(at: file)
        return nil
      }
      downloaded = file
      return file
    } catch {
      if result != nil { return nil }
      throw error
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

  func play() throws {
    guard result == nil else { return }
    if let player {
      player.playImmediately(atRate: rate)
    } else if let synthesizer, let utterance {
      if synthesizer.isPaused { synthesizer.continueSpeaking() } else if !synthesizer.isSpeaking {
        synthesizer.speak(utterance)
      }
    } else {
      throw RuntimeError("No speech is loaded")
    }
  }

  func finished() async throws {
    try await withCheckedThrowingContinuation { continuation in
      if let result {
        continuation.resume(with: result)
      } else {
        waiters.append(continuation)
      }
    }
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
    download?.cancel()
    if let downloaded { try? FileManager.default.removeItem(at: downloaded) }
    loading?.resume(with: outcome)
    loading = nil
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
