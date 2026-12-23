/**
 * Routes HTMLAudioElement TTS output through a local WebRTC loopback (`RTCPeerConnection` pair)
 * so Chromium and Electron register the audio in their built-in AEC3 echo-cancellation reference.
 * Falls back transparently to direct element playback when WebRTC or Web Audio is unavailable.
 */
export class WebRtcEchoCancelledAudioSink {
  private audioContext: AudioContext | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private senderPc: RTCPeerConnection | null = null;
  private receiverPc: RTCPeerConnection | null = null;
  private sinkAudio: HTMLAudioElement | null = null;
  private initPromise: Promise<boolean> | null = null;
  private cancelPendingWait: (() => void) | null = null;
  private ready = false;
  private unavailable = false;
  private disposed = false;

  async unlock(): Promise<boolean> {
    if (this.disposed || this.unavailable) return false;
    if (this.ready) {
      await this.audioContext?.resume().catch(() => undefined);
      if (this.sinkAudio?.paused) {
        await this.sinkAudio.play().catch(() => undefined);
      }
      return true;
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  attachAudioElement(audio: HTMLAudioElement): (() => void) | null {
    if (
      this.disposed ||
      !this.ready ||
      !this.audioContext ||
      this.audioContext.state === "closed" ||
      !this.destination
    ) {
      return null;
    }
    try {
      void this.audioContext.resume().catch(() => undefined);
      if (this.sinkAudio?.paused) {
        void this.sinkAudio.play().catch(() => undefined);
      }
      const source = this.audioContext.createMediaElementSource(audio);
      source.connect(this.destination);
      let disconnected = false;
      return () => {
        if (disconnected) return;
        disconnected = true;
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors during teardown.
        }
      };
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.ready = false;
    this.cancelPendingWait?.();
    this.cancelPendingWait = null;
    this.teardownGraph();
  }

  private async initialize(): Promise<boolean> {
    if (
      typeof window === "undefined" ||
      typeof AudioContext === "undefined" ||
      typeof RTCPeerConnection === "undefined"
    ) {
      this.unavailable = true;
      return false;
    }

    let context: AudioContext | null = null;
    let destination: MediaStreamAudioDestinationNode | null = null;
    let sender: RTCPeerConnection | null = null;
    let receiver: RTCPeerConnection | null = null;
    let sinkAudio: HTMLAudioElement | null = null;

    const cleanupLocal = () => {
      if (sinkAudio) {
        sinkAudio.pause();
        sinkAudio.srcObject = null;
      }
      sender?.close();
      receiver?.close();
      destination?.stream.getTracks().forEach((track) => track.stop());
      void context?.close().catch(() => undefined);
    };

    try {
      context = new AudioContext();
      destination = context.createMediaStreamDestination();
      const track = destination.stream.getAudioTracks()[0];
      if (!track) {
        cleanupLocal();
        this.unavailable = true;
        return false;
      }

      sender = new RTCPeerConnection();
      receiver = new RTCPeerConnection();

      const remoteStreamReady = new Promise<MediaStream>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          this.cancelPendingWait = null;
          reject(new Error("WebRTC loopback track timed out"));
        }, 3_000);
        this.cancelPendingWait = () => {
          window.clearTimeout(timeout);
          this.cancelPendingWait = null;
          reject(new Error("WebRTC loopback disposed"));
        };
        receiver!.ontrack = (event) => {
          window.clearTimeout(timeout);
          this.cancelPendingWait = null;
          const stream = event.streams[0] ?? new MediaStream([event.track]);
          resolve(stream);
        };
      });

      sender.onicecandidate = (event) => {
        if (event.candidate && receiver) {
          void receiver.addIceCandidate(event.candidate).catch(() => undefined);
        }
      };
      receiver.onicecandidate = (event) => {
        if (event.candidate && sender) {
          void sender.addIceCandidate(event.candidate).catch(() => undefined);
        }
      };

      sender.addTrack(track, destination.stream);
      const offer = await sender.createOffer();
      await sender.setLocalDescription(offer);
      await receiver.setRemoteDescription(offer);
      const answer = await receiver.createAnswer();
      await receiver.setLocalDescription(answer);
      await sender.setRemoteDescription(answer);

      const remoteStream = await remoteStreamReady;
      if (this.disposed) {
        cleanupLocal();
        return false;
      }

      sinkAudio = new Audio();
      sinkAudio.autoplay = true;
      sinkAudio.setAttribute("playsinline", "true");
      sinkAudio.srcObject = remoteStream;

      await context.resume().catch(() => undefined);
      await sinkAudio.play();

      if (this.disposed) {
        cleanupLocal();
        return false;
      }

      this.audioContext = context;
      this.destination = destination;
      this.senderPc = sender;
      this.receiverPc = receiver;
      this.sinkAudio = sinkAudio;
      this.ready = true;
      return true;
    } catch {
      cleanupLocal();
      this.unavailable = true;
      return false;
    }
  }

  private teardownGraph(): void {
    if (this.sinkAudio) {
      this.sinkAudio.pause();
      this.sinkAudio.srcObject = null;
      this.sinkAudio = null;
    }
    this.senderPc?.close();
    this.senderPc = null;
    this.receiverPc?.close();
    this.receiverPc = null;
    this.destination?.stream.getTracks().forEach((track) => track.stop());
    this.destination = null;
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
  }
}
