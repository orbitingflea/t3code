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
      await self.take()?.close()
      let capture = await MainActor.run {
        LiveCapture(
          onSamples: { [weak self] samples in
            guard let self, self.lock.withLock({ !self.paused && self.capture != nil }) else {
              return
            }
            let data = samples.withUnsafeBytes { Data($0) }
            guard let buffer = try? ArrayBuffer.copy(data: data) else { return }
            onPcm.callAndForget(buffer)
          },
          onInterrupted: { onInterrupted.callAndForget($0) },
          onEnded: { [weak self] in
            self?.take()?.close()
            onEnded.callAndForget(())
          })
      }
      self.lock.withLock {
        self.paused = false
        self.capture = capture
      }
      do {
        try await capture.open(options: options)
      } catch {
        await self.take()?.close()
        throw error
      }
      // `stop` ran while the microphone was opening.
      if self.lock.withLock({ self.capture !== capture }) { await capture.close() }
    }
  }

  func setPaused(paused: Bool) throws {
    let capture = lock.withLock {
      self.paused = paused
      return self.capture
    }
    Task { @MainActor in capture?.setPaused(paused) }
  }

  func stop() throws -> any Promise<Void> {
    return .async { await self.take()?.close() }
  }

  private func take() -> LiveCapture? {
    lock.withLock {
      defer { capture = nil }
      return capture
    }
  }
}

/** Converts the microphone's own format to 16 kHz mono float samples. */
@MainActor
private final class LiveCapture {
  private let engine = AVAudioEngine()
  private let onSamples: @Sendable ([Float]) -> Void
  private let onInterrupted: @MainActor (Bool) -> Void
  private let onEnded: @MainActor () -> Void
  private var observers: [NSObjectProtocol] = []
  private var playbackNodes: CallPlaybackNodes?
  private var call = false
  private var closed = false
  private var paused = false
  private var interrupted = false

  init(
    onSamples: @escaping @Sendable ([Float]) -> Void,
    onInterrupted: @escaping @MainActor (Bool) -> Void,
    onEnded: @escaping @MainActor () -> Void
  ) {
    self.onSamples = onSamples
    self.onInterrupted = onInterrupted
    self.onEnded = onEnded
  }

  func open(options: LiveAudioOptions) throws {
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
    try listen()
    if let playbackNodes {
      CallPlaybackHost.setActive(playbackNodes)
    }

    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: session, queue: .main
      ) { [weak self] notification in
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        let began = type == .began
        Task { @MainActor [weak self] in self?.setInterrupted(began) }
      },
      // Plugging in a headset stops the engine and can change the microphone's format.
      center.addObserver(
        forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
      ) { [weak self] _ in
        Task { @MainActor [weak self] in self?.resume() }
      },
      // Switching stereo Bluetooth headphones may keep the format and skip engine reconfiguration.
      center.addObserver(
        forName: AVAudioSession.routeChangeNotification, object: session, queue: .main
      ) { [weak self] _ in
        Task { @MainActor [weak self] in self?.handleRouteChange() }
      },
    ]
  }

  func close() {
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

  /** Only a call keeps its microphone open while paused: that is what keeps the app running. */
  func setPaused(_ paused: Bool) {
    guard !call, !closed, paused != self.paused else { return }
    self.paused = paused
    if paused { engine.pause() } else { resume() }
  }

  private func setInterrupted(_ interrupted: Bool) {
    guard !closed else { return }
    self.interrupted = interrupted
    resume()
    if !closed { onInterrupted(interrupted) }
  }

  private func shouldUseVoiceProcessing() -> Bool {
    call
      || !AVAudioSession.sharedInstance().currentRoute.outputs.contains(where: {
        $0.portType == .bluetoothA2DP
      })
  }

  private func handleRouteChange() {
    guard !call, !closed, !paused, !interrupted else { return }
    if engine.inputNode.isVoiceProcessingEnabled != shouldUseVoiceProcessing() {
      resume()
    }
  }

  private func resume() {
    guard !closed, !paused, !interrupted else { return }
    do {
      try AVAudioSession.sharedInstance().setActive(true)
      try listen()
      playbackNodes?.notifyEngineRestarted()
    } catch {
      close()
      onEnded()
    }
  }

  private func listen() throws {
    playbackNodes?.connect()
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    // Voice processing would drop stereo Bluetooth headphones to call quality, and they make no echo.
    let wantVoiceProcessing = shouldUseVoiceProcessing()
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
    let deliver = onSamples
    input.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
      guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
      var supplied = false
      converter.convert(to: output, error: nil) { _, status in
        status.pointee = supplied ? .noDataNow : .haveData
        defer { supplied = true }
        return supplied ? nil : buffer
      }
      guard output.frameLength > 0, let channel = output.floatChannelData?[0] else { return }
      deliver(Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength))))
    }
    engine.prepare()
    try engine.start()
  }
}
