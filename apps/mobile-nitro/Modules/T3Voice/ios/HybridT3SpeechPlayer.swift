internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import UniformTypeIdentifiers

final class HybridT3SpeechPlayer: HybridT3SpeechPlayerSpec {
  private let speech = SpeechPlayback()

  func loadUrl(url: String, rate: Double) throws -> any Promise<Void> {
    guard let parsed = URL(string: url) else { throw RuntimeError("Invalid speech URL") }
    return .async { try await self.speech.load(url: parsed, rate: Float(rate)) }
  }

  func loadText(text: String, language: String, voice: String, rate: Double) throws -> any Promise<Void> {
    return .async {
      try await self.speech.load(text: text, language: language, voice: voice, rate: Float(rate))
    }
  }

  func play(onPlayingState: any Callback<(Bool), Void>) throws -> any Promise<Void> {
    try MainActor.assumeIsolated {
      try speech.play(onPlayingState: { onPlayingState.callAndForget($0) })
    }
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
private final class SpeechPlayback {
  private var buffer: AVAudioPCMBuffer?
  private var rate: Float = 1
  private var sharedNodes: CallPlaybackNodes?
  private var standaloneNodes: CallPlaybackNodes?
  private var playToken = 0
  private var started = false
  private var paused = false
  private var startFrameOffset: AVAudioFramePosition = 0
  private var savedPositionSeconds: Double = 0
  private var loadTask: Task<AVAudioPCMBuffer?, any Error>?
  private var synthesizer: AVSpeechSynthesizer?
  private var synthesisContinuation: CheckedContinuation<AVAudioPCMBuffer?, any Error>?
  private var result: Result<Void, any Error>?
  private var waiters: [CheckedContinuation<Void, any Error>] = []
  private var onPlayingState: ((Bool) -> Void)?
  private var lastPlaying = false

  private var activeNodes: CallPlaybackNodes? { sharedNodes ?? standaloneNodes }

  private var durationSeconds: Double {
    guard let buffer else { return 0 }
    return Double(buffer.frameLength) / CallPlaybackNodes.format.sampleRate
  }

  func load(url: URL, rate: Float) async throws {
    guard result == nil else { return }
    self.rate = rate
    let task = Task.detached { try await Self.downloadAndDecode(from: url) }
    loadTask = task
    do {
      let decoded = try await task.value
      loadTask = nil
      guard result == nil else { return }
      buffer = decoded
    } catch {
      loadTask = nil
      if result != nil { return }
      throw error
    }
  }

  func load(text: String, language: String, voice: String, rate: Float) async throws {
    guard result == nil else { return }
    self.rate = rate
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      buffer = Self.makeBuffer(from: [])
      return
    }
    let utterance = AVSpeechUtterance(string: text)
    if !voice.isEmpty {
      utterance.voice =
        AVSpeechSynthesisVoice(identifier: voice)
        ?? AVSpeechSynthesisVoice.speechVoices().first(where: { $0.name == voice })
    }
    if utterance.voice == nil, !language.isEmpty {
      utterance.voice = AVSpeechSynthesisVoice(language: language)
    }
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate

    let synthesizer = AVSpeechSynthesizer()
    self.synthesizer = synthesizer
    let collector = SpeechBufferCollector()

    let synthesized: AVAudioPCMBuffer? = try await withCheckedThrowingContinuation { continuation in
      if result != nil {
        continuation.resume(returning: nil)
        return
      }
      synthesisContinuation = continuation
      synthesizer.write(utterance) { [weak self] audioBuffer in
        guard let outcome = collector.append(audioBuffer) else { return }
        Task { @MainActor [weak self] in
          guard let self, let pending = self.synthesisContinuation else { return }
          self.synthesisContinuation = nil
          self.synthesizer = nil
          pending.resume(with: outcome.map { Optional($0) })
        }
      }
    }
    guard result == nil else { return }
    buffer = synthesized
  }

  func play(onPlayingState: @escaping (Bool) -> Void) throws {
    guard result == nil else { return }
    guard let buffer else { throw RuntimeError("No speech is loaded") }
    self.onPlayingState = onPlayingState
    if buffer.frameLength == 0 {
      settle(.success(()))
      return
    }
    if started {
      if paused {
        paused = false
        activeNodes?.playerNode.play()
        emitPlaying(true)
      }
      return
    }

    let nodes = try acquireNodes()
    started = true
    paused = false
    nodes.timePitch.rate = rate
    schedule(buffer: buffer, fromFrame: 0, on: nodes)
    nodes.playerNode.play()
    emitPlaying(true)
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
    guard result == nil, started, !paused, let nodes = activeNodes else { return }
    savedPositionSeconds = currentPositionSeconds()
    paused = true
    nodes.playerNode.pause()
    emitPlaying(false)
  }

  func setRate(_ rate: Float) {
    self.rate = rate
    activeNodes?.timePitch.rate = rate
  }

  func progress() -> SpeechProgress {
    SpeechProgress(positionSeconds: currentPositionSeconds(), durationSeconds: durationSeconds)
  }

  private func emitPlaying(_ playing: Bool) {
    guard lastPlaying != playing else { return }
    lastPlaying = playing
    onPlayingState?(playing)
  }

  func settle(_ outcome: Result<Void, any Error>) {
    guard result == nil else { return }
    savedPositionSeconds = currentPositionSeconds()
    result = outcome
    emitPlaying(false)
    onPlayingState = nil
    playToken += 1
    loadTask?.cancel()
    loadTask = nil
    synthesizer?.stopSpeaking(at: .immediate)
    synthesizer = nil
    synthesisContinuation?.resume(returning: nil)
    synthesisContinuation = nil
    if let sharedNodes {
      sharedNodes.release(ownerId: ObjectIdentifier(self))
      self.sharedNodes = nil
    }
    if let standaloneNodes {
      standaloneNodes.playerNode.stop()
      standaloneNodes.engine.stop()
      self.standaloneNodes = nil
    }
    waiters.forEach { $0.resume(with: outcome) }
    waiters = []
  }

  private func acquireNodes() throws -> CallPlaybackNodes {
    if let callNodes = CallPlaybackHost.current {
      sharedNodes = callNodes
      callNodes.claim(
        ownerId: ObjectIdentifier(self),
        onStop: { [weak self] in Task { @MainActor in self?.settle(.success(())) } },
        onRestart: { [weak self] in Task { @MainActor in self?.resumeAfterEngineRestart() } }
      )
      return callNodes
    }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio)
    try? session.setActive(true)
    let engine = AVAudioEngine()
    let nodes = CallPlaybackNodes(engine: engine)
    nodes.connect()
    engine.prepare()
    try engine.start()
    standaloneNodes = nodes
    return nodes
  }

  private func resumeAfterEngineRestart() {
    guard result == nil, started, !paused, let buffer, let nodes = activeNodes else { return }
    let frameOffset = AVAudioFramePosition(
      savedPositionSeconds * CallPlaybackNodes.format.sampleRate)
    nodes.timePitch.rate = rate
    schedule(buffer: buffer, fromFrame: frameOffset, on: nodes)
    nodes.playerNode.play()
  }

  private func schedule(
    buffer: AVAudioPCMBuffer,
    fromFrame: AVAudioFramePosition,
    on nodes: CallPlaybackNodes
  ) {
    let clampedOffset = max(0, min(fromFrame, AVAudioFramePosition(buffer.frameLength)))
    guard let segment = Self.slice(buffer: buffer, fromFrame: clampedOffset) else {
      settle(.success(()))
      return
    }
    playToken += 1
    let token = playToken
    startFrameOffset = clampedOffset
    nodes.playerNode.stop()
    nodes.playerNode.scheduleBuffer(
      segment, at: nil, options: [], completionCallbackType: .dataPlayedBack
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.result == nil, self.playToken == token else { return }
        self.savedPositionSeconds = self.durationSeconds
        self.settle(.success(()))
      }
    }
  }

  private func currentPositionSeconds() -> Double {
    let duration = durationSeconds
    if started, !paused,
      let nodes = activeNodes,
      let nodeTime = nodes.playerNode.lastRenderTime,
      let playerTime = nodes.playerNode.playerTime(forNodeTime: nodeTime)
    {
      let frames = startFrameOffset + playerTime.sampleTime
      let seconds = Double(max(0, frames)) / CallPlaybackNodes.format.sampleRate
      savedPositionSeconds = min(duration, seconds)
      return savedPositionSeconds
    }
    return min(duration, savedPositionSeconds)
  }

  private nonisolated static func downloadAndDecode(from url: URL) async throws -> AVAudioPCMBuffer {
    let (temporary, response) = try await URLSession.shared.download(from: url)
    // AVFoundation reads a local file's format from its extension.
    let type = response.mimeType.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension }
    let file = FileManager.default.temporaryDirectory
      .appendingPathComponent("reply-\(UUID().uuidString)")
      .appendingPathExtension(type ?? "mp3")
    try FileManager.default.moveItem(at: temporary, to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    try Task.checkCancellation()
    return try decodeFile(at: file)
  }

  private nonisolated static func decodeFile(at url: URL) throws -> AVAudioPCMBuffer {
    let file = try AVAudioFile(forReading: url)
    let sourceFormat = file.processingFormat
    let targetFormat = CallPlaybackNodes.format
    guard let converter = AVAudioConverter(from: sourceFormat, to: targetFormat),
      let readBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: 8_192),
      let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: 16_384)
    else { throw RuntimeError("Could not decode the reply audio") }

    var samples: [Float] = []
    var eof = false
    var readError: (any Error)?
    while true {
      outBuffer.frameLength = outBuffer.frameCapacity
      var convertError: NSError?
      let status = converter.convert(to: outBuffer, error: &convertError) { _, outStatus in
        if eof || file.framePosition >= file.length {
          eof = true
          outStatus.pointee = .endOfStream
          return nil
        }
        do {
          try file.read(into: readBuffer, frameCount: readBuffer.frameCapacity)
          if readBuffer.frameLength == 0 {
            eof = true
            outStatus.pointee = .endOfStream
            return nil
          }
          outStatus.pointee = .haveData
          return readBuffer
        } catch {
          readError = error
          outStatus.pointee = .endOfStream
          return nil
        }
      }
      if let readError { throw readError }
      if let convertError { throw convertError }
      if outBuffer.frameLength > 0, let channel = outBuffer.floatChannelData?[0] {
        samples.append(
          contentsOf: UnsafeBufferPointer(start: channel, count: Int(outBuffer.frameLength)))
      }
      if status == .endOfStream || status == .error { break }
    }
    return makeBuffer(from: samples)
  }

  private nonisolated static func makeBuffer(from samples: [Float]) -> AVAudioPCMBuffer {
    let count = AVAudioFrameCount(samples.count)
    let buffer = AVAudioPCMBuffer(
      pcmFormat: CallPlaybackNodes.format, frameCapacity: max(1, count))!
    buffer.frameLength = count
    if count > 0, let channel = buffer.floatChannelData?[0] {
      samples.withUnsafeBufferPointer { source in
        if let base = source.baseAddress {
          channel.update(from: base, count: samples.count)
        }
      }
    }
    return buffer
  }

  private nonisolated static func slice(
    buffer: AVAudioPCMBuffer,
    fromFrame: AVAudioFramePosition
  ) -> AVAudioPCMBuffer? {
    let total = Int(buffer.frameLength)
    let offset = Int(fromFrame)
    guard offset < total else { return nil }
    if offset == 0 { return buffer }
    let remaining = total - offset
    guard let slice = AVAudioPCMBuffer(
      pcmFormat: CallPlaybackNodes.format, frameCapacity: AVAudioFrameCount(remaining)),
      let source = buffer.floatChannelData?[0],
      let dest = slice.floatChannelData?[0]
    else { return nil }
    slice.frameLength = AVAudioFrameCount(remaining)
    dest.update(from: source.advanced(by: offset), count: remaining)
    return slice
  }
}

private final class SpeechBufferCollector: @unchecked Sendable {
  private let lock = NSLock()
  private var finished = false
  private var converter: AVAudioConverter?
  private var sourceFormat: AVAudioFormat?
  private var samples: [Float] = []

  func append(_ audioBuffer: AVAudioBuffer) -> Result<AVAudioPCMBuffer, any Error>? {
    lock.withLock {
      guard !finished else { return nil }
      guard let pcm = audioBuffer as? AVAudioPCMBuffer else {
        finished = true
        return .failure(RuntimeError("Could not synthesize the reply"))
      }
      // iOS 17+ Float32 speech synthesis terminates with a 1-frame empty buffer instead of 0 frames.
      let isEnd = pcm.frameLength == 0
        || (pcm.format.commonFormat == .pcmFormatFloat32 && pcm.frameLength <= 1)
      if isEnd {
        finished = true
        do {
          try drainConverter()
          let count = AVAudioFrameCount(samples.count)
          let buffer = AVAudioPCMBuffer(
            pcmFormat: CallPlaybackNodes.format, frameCapacity: max(1, count))!
          buffer.frameLength = count
          if count > 0, let dest = buffer.floatChannelData?[0] {
            samples.withUnsafeBufferPointer { src in
              if let base = src.baseAddress { dest.update(from: base, count: samples.count) }
            }
          }
          return .success(buffer)
        } catch {
          return .failure(error)
        }
      }
      do {
        try convert(pcm)
        return nil
      } catch {
        finished = true
        return .failure(error)
      }
    }
  }

  private func convert(_ pcm: AVAudioPCMBuffer) throws {
    if sourceFormat != pcm.format {
      try drainConverter()
      guard let next = AVAudioConverter(from: pcm.format, to: CallPlaybackNodes.format) else {
        throw RuntimeError("Could not convert the synthesized reply")
      }
      converter = next
      sourceFormat = pcm.format
    }
    guard let converter,
      let out = AVAudioPCMBuffer(pcmFormat: CallPlaybackNodes.format, frameCapacity: 16_384)
    else { throw RuntimeError("Could not convert the synthesized reply") }
    var supplied = false
    while true {
      out.frameLength = out.frameCapacity
      var error: NSError?
      let status = converter.convert(to: out, error: &error) { _, outStatus in
        if supplied {
          outStatus.pointee = .noDataNow
          return nil
        }
        supplied = true
        outStatus.pointee = .haveData
        return pcm
      }
      if let error { throw error }
      if out.frameLength > 0, let channel = out.floatChannelData?[0] {
        samples.append(
          contentsOf: UnsafeBufferPointer(start: channel, count: Int(out.frameLength)))
      }
      if status != .haveData { break }
    }
  }

  private func drainConverter() throws {
    guard let converter,
      let out = AVAudioPCMBuffer(pcmFormat: CallPlaybackNodes.format, frameCapacity: 4_096)
    else { return }
    while true {
      out.frameLength = out.frameCapacity
      var error: NSError?
      let status = converter.convert(to: out, error: &error) { _, outStatus in
        outStatus.pointee = .endOfStream
        return nil
      }
      if let error { throw error }
      if out.frameLength > 0, let channel = out.floatChannelData?[0] {
        samples.append(
          contentsOf: UnsafeBufferPointer(start: channel, count: Int(out.frameLength)))
      }
      if status == .endOfStream || status == .error || out.frameLength == 0 { break }
    }
  }
}
