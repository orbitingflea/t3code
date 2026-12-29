internal import AVFoundation
internal import Foundation
internal import NitroModules

internal final class CallPlaybackNodes: @unchecked Sendable {
  static let format = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 1, interleaved: false)!

  let engine: AVAudioEngine
  let playerNode = AVAudioPlayerNode()
  let timePitch = AVAudioUnitTimePitch()
  private let lock = NSLock()
  private var activeOwnerId: ObjectIdentifier?
  private var onStopOwner: (() -> Void)?
  private var onRestartOwner: (() -> Void)?

  init(engine: AVAudioEngine) {
    self.engine = engine
    engine.attach(playerNode)
    engine.attach(timePitch)
  }

  func connect() {
    engine.connect(playerNode, to: timePitch, format: Self.format)
    engine.connect(timePitch, to: engine.mainMixerNode, format: Self.format)
  }

  func claim(
    ownerId: ObjectIdentifier,
    onStop: @escaping () -> Void,
    onRestart: @escaping () -> Void
  ) {
    let previous = lock.withLock { () -> (() -> Void)? in
      let old = activeOwnerId != ownerId ? onStopOwner : nil
      activeOwnerId = ownerId
      onStopOwner = onStop
      onRestartOwner = onRestart
      return old
    }
    previous?()
  }

  func release(ownerId: ObjectIdentifier) {
    let shouldStop = lock.withLock { () -> Bool in
      guard activeOwnerId == ownerId else { return false }
      activeOwnerId = nil
      onStopOwner = nil
      onRestartOwner = nil
      return true
    }
    if shouldStop { playerNode.stop() }
  }

  func notifyEngineRestarted() {
    let handler = lock.withLock { onRestartOwner }
    handler?()
  }

  func close() {
    let previous = lock.withLock { () -> (() -> Void)? in
      let old = onStopOwner
      activeOwnerId = nil
      onStopOwner = nil
      onRestartOwner = nil
      return old
    }
    playerNode.stop()
    previous?()
  }
}

internal enum CallPlaybackHost {
  private static let lock = NSLock()
  private static var active: CallPlaybackNodes?

  static var current: CallPlaybackNodes? {
    lock.withLock { active }
  }

  static func setActive(_ nodes: CallPlaybackNodes) {
    let previous = lock.withLock { () -> CallPlaybackNodes? in
      let old = active
      active = nodes
      return old
    }
    if previous !== nodes { previous?.close() }
  }

  static func clear(_ nodes: CallPlaybackNodes) {
    let cleared = lock.withLock { () -> Bool in
      guard active === nodes else { return false }
      active = nil
      return true
    }
    if cleared { nodes.close() }
  }
}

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
    capture?.setPaused(paused)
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
  private let queue = DispatchQueue(label: "t3.live-audio.capture")
  private let engine = AVAudioEngine()
  private let onSamples: @Sendable ([Float]) -> Void
  private let onInterrupted: @Sendable (Bool) -> Void
  private let onEnded: @Sendable () -> Void
  private var observers: [NSObjectProtocol] = []
  private var playbackNodes: CallPlaybackNodes?
  private var call = false
  private var closed = false
  private var paused = false
  private var interrupted = false

  init(
    onSamples: @escaping @Sendable ([Float]) -> Void,
    onInterrupted: @escaping @Sendable (Bool) -> Void,
    onEnded: @escaping @Sendable () -> Void
  ) {
    self.onSamples = onSamples
    self.onInterrupted = onInterrupted
    self.onEnded = onEnded
  }

  func open(options: LiveAudioOptions) throws {
    try queue.sync {
      guard !closed else { return }
      call = options.call
      let session = AVAudioSession.sharedInstance()
      var category: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
      category.insert(options.allowBluetooth ? .allowBluetoothHFP : .allowBluetoothA2DP)
      if !options.call { category.insert(.mixWithOthers) }
      // `.voiceChat` implicitly enables Bluetooth HFP; use `.spokenAudio` when HFP is disabled
      // since VoiceProcessingIO is explicitly enabled below for calls.
      try session.setCategory(
        .playAndRecord,
        mode: options.call && options.allowBluetooth ? .voiceChat : .spokenAudio,
        options: category)
      try session.setActive(true)
      if let input = session.availableInputs?.first(where: { $0.uid == options.inputUid }) {
        try session.setPreferredInput(input)
      }
      if options.call {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        playbackNodes = CallPlaybackNodes(engine: engine)
      }
      try listenLocked()
      if let playbackNodes {
        CallPlaybackHost.setActive(playbackNodes)
      }

      let center = NotificationCenter.default
      observers = [
        center.addObserver(
          forName: AVAudioSession.interruptionNotification, object: session, queue: nil
        ) { [weak self] notification in
          guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw)
          else { return }
          self?.queue.async { self?.setInterruptedLocked(type == .began) }
        },
        // Plugging in a headset stops the engine and can change the microphone's format.
        center.addObserver(
          forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in self?.queue.async { self?.resumeLocked() } },
      ]
    }
  }

  func close() {
    queue.sync { closeLocked() }
  }

  /** Only a call keeps its microphone open while paused: that is what keeps the app running. */
  func setPaused(_ paused: Bool) {
    queue.async { [weak self] in
      guard let self, !self.call, !self.closed, paused != self.paused else { return }
      self.paused = paused
      if paused { self.engine.pause() } else { self.resumeLocked() }
    }
  }

  private func closeLocked() {
    guard !closed else { return }
    closed = true
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    if let playbackNodes {
      CallPlaybackHost.clear(playbackNodes)
      self.playbackNodes = nil
    }
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    let session = AVAudioSession.sharedInstance()
    try? session.setPreferredInput(nil)
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func setInterruptedLocked(_ interrupted: Bool) {
    guard !closed else { return }
    self.interrupted = interrupted
    resumeLocked()
    if !closed {
      let notify = onInterrupted
      DispatchQueue.main.async { notify(interrupted) }
    }
  }

  private func resumeLocked() {
    guard !closed, !paused, !interrupted else { return }
    do {
      try AVAudioSession.sharedInstance().setActive(true)
      try listenLocked()
      playbackNodes?.notifyEngineRestarted()
    } catch {
      closeLocked()
      let notifyEnded = onEnded
      DispatchQueue.main.async { notifyEnded() }
    }
  }

  private func listenLocked() throws {
    playbackNodes?.connect()
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    // Voice processing would drop stereo Bluetooth headphones to call quality, and they make no echo.
    let wantVoiceProcessing =
      call
      || !AVAudioSession.sharedInstance().currentRoute.outputs.contains(where: {
        $0.portType == .bluetoothA2DP
      })
    if input.isVoiceProcessingEnabled != wantVoiceProcessing {
      if engine.isRunning { engine.stop() }
      try input.setVoiceProcessingEnabled(wantVoiceProcessing)
      if wantVoiceProcessing {
        input.voiceProcessingOtherAudioDuckingConfiguration = .init(
          enableAdvancedDucking: false, duckingLevel: .min)
      }
    }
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
