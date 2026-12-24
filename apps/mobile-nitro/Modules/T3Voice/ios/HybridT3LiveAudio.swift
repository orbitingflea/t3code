internal import AVFoundation
internal import Foundation
internal import NitroModules

final class HybridT3LiveAudio: HybridT3LiveAudioSpec {
  private let lock = NSLock()
  // Guarded by `lock`.
  private var paused = false
  private var capture: LiveCapture?

  func start(
    options: LiveAudioOptions,
    onPcm: any Callback<(ArrayBuffer), Void>,
    onInterrupted: any Callback<(Bool), Void>,
    onEnded: any Callback<(), Void>
  ) throws -> any Promise<Void> {
    return .async {
      self.take()?.close()
      let capture = LiveCapture(
        onSamples: { [weak self] samples in
          guard let self, !self.lock.withLock({ self.paused }) else { return }
          let data = samples.withUnsafeBytes { Data($0) }
          guard let buffer = try? ArrayBuffer.copy(data: data) else { return }
          onPcm.callAndForget(buffer)
        },
        onInterrupted: { onInterrupted.callAndForget($0) },
        onEnded: { [weak self] in
          self?.take()?.close()
          onEnded.callAndForget(())
        })
      self.lock.withLock {
        self.paused = false
        self.capture = capture
      }
      do {
        try capture.open(options: options)
      } catch {
        self.take()?.close()
        throw error
      }
      // `stop` ran while the microphone was opening.
      if self.lock.withLock({ self.capture !== capture }) { capture.close() }
    }
  }

  func setPaused(paused: Bool) throws {
    let capture = lock.withLock {
      self.paused = paused
      return self.capture
    }
    DispatchQueue.main.async { capture?.setPaused(paused) }
  }

  func stop() throws -> any Promise<Void> {
    return .async { self.take()?.close() }
  }

  private func take() -> LiveCapture? {
    lock.withLock {
      defer { capture = nil }
      return capture
    }
  }
}

/** Converts the microphone's own format to 16 kHz mono float samples. */
private final class LiveCapture: @unchecked Sendable {
  private let engine = AVAudioEngine()
  private let onSamples: ([Float]) -> Void
  private let onInterrupted: (Bool) -> Void
  private let onEnded: () -> Void
  private var observers: [NSObjectProtocol] = []
  private var call = false
  private var closed = false
  private var paused = false
  private var interrupted = false

  init(
    onSamples: @escaping ([Float]) -> Void,
    onInterrupted: @escaping (Bool) -> Void,
    onEnded: @escaping () -> Void
  ) {
    self.onSamples = onSamples
    self.onInterrupted = onInterrupted
    self.onEnded = onEnded
  }

  func open(options: LiveAudioOptions) throws {
    call = options.call
    let session = AVAudioSession.sharedInstance()
    var category: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
    category.insert(options.allowBluetooth ? .allowBluetoothHFP : .allowBluetoothA2DP)
    if !options.call { category.insert(.mixWithOthers) }
    try session.setCategory(
      .playAndRecord, mode: options.call ? .voiceChat : .spokenAudio, options: category)
    try session.setActive(true)
    if let input = session.availableInputs?.first(where: { $0.uid == options.inputUid }) {
      try session.setPreferredInput(input)
    }
    if options.call { try engine.inputNode.setVoiceProcessingEnabled(true) }
    try listen()

    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: session, queue: .main
      ) { [weak self] notification in
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        self?.setInterrupted(type == .began)
      },
      // Plugging in a headset stops the engine and can change the microphone's format.
      center.addObserver(
        forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
      ) { [weak self] _ in self?.resume() },
    ]
  }

  func close() {
    closed = true
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    let session = AVAudioSession.sharedInstance()
    try? session.setPreferredInput(nil)
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  /** Only a call keeps its microphone open while paused: that is what keeps the app running. */
  func setPaused(_ paused: Bool) {
    guard !call, !closed, paused != self.paused else { return }
    self.paused = paused
    if paused { engine.pause() } else { resume() }
  }

  private func setInterrupted(_ interrupted: Bool) {
    self.interrupted = interrupted
    resume()
    if !closed { onInterrupted(interrupted) }
  }

  private func resume() {
    guard !closed, !paused, !interrupted else { return }
    do {
      try AVAudioSession.sharedInstance().setActive(true)
      try listen()
    } catch {
      onEnded()
    }
  }

  private func listen() throws {
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0,
      let target = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
      let converter = AVAudioConverter(from: format, to: target)
    else { throw RuntimeError("Could not start the microphone") }
    // Voice processing can report several channels, of which the first holds the voice.
    if format.channelCount > 1 { converter.channelMap = [0] }
    let ratio = target.sampleRate / format.sampleRate
    input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [weak self] buffer, _ in
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
      guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
      var supplied = false
      converter.convert(to: output, error: nil) { _, status in
        status.pointee = supplied ? .noDataNow : .haveData
        defer { supplied = true }
        return supplied ? nil : buffer
      }
      guard output.frameLength > 0, let channel = output.floatChannelData?[0] else { return }
      self?.onSamples(Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength))))
    }
    engine.prepare()
    try engine.start()
  }
}
