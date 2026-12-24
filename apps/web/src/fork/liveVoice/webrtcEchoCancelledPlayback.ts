const SETUP_TIMEOUT_MS = 3_000;

function isUnhealthyPeerState(pc: RTCPeerConnection | null): boolean {
  if (!pc) return true;
  return (
    pc.connectionState === "failed" ||
    pc.connectionState === "disconnected" ||
    pc.connectionState === "closed" ||
    pc.iceConnectionState === "failed" ||
    pc.iceConnectionState === "disconnected" ||
    pc.iceConnectionState === "closed"
  );
}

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
  private initAbort: AbortController | null = null;
  private ready = false;
  private unavailable = false;
  private disposed = false;

  async unlock(): Promise<boolean> {
    if (this.disposed || this.unavailable) return false;
    if (this.ready) {
      if (
        !this.audioContext ||
        this.audioContext.state === "closed" ||
        isUnhealthyPeerState(this.senderPc) ||
        isUnhealthyPeerState(this.receiverPc)
      ) {
        this.markUnavailable();
        return false;
      }
      void this.audioContext.resume().catch(() => undefined);
      if (this.sinkAudio?.paused) {
        void this.sinkAudio.play().catch(() => undefined);
      }
      return this.ready;
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private activeGraph(): {
    readonly context: AudioContext;
    readonly destination: MediaStreamAudioDestinationNode;
  } | null {
    if (
      this.disposed ||
      !this.ready ||
      !this.audioContext ||
      this.audioContext.state === "closed" ||
      !this.destination ||
      isUnhealthyPeerState(this.senderPc) ||
      isUnhealthyPeerState(this.receiverPc)
    ) {
      if (this.ready) this.markUnavailable();
      return null;
    }
    void this.audioContext.resume().catch(() => undefined);
    if (this.sinkAudio?.paused) {
      void this.sinkAudio.play().catch(() => undefined);
    }
    return { context: this.audioContext, destination: this.destination };
  }

  getPcmOutput(): { readonly context: AudioContext; readonly destination: AudioNode } | null {
    return this.activeGraph();
  }

  attachAudioElement(audio: HTMLAudioElement): (() => void) | null {
    const graph = this.activeGraph();
    if (!graph) return null;
    try {
      const source = graph.context.createMediaElementSource(audio);
      source.connect(graph.destination);
      let disconnected = false;
      return () => {
        if (disconnected) return;
        disconnected = true;
        try {
          source.disconnect();
        } catch {}
      };
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.ready = false;
    this.initAbort?.abort();
    this.initAbort = null;
    this.teardownGraph();
  }

  private markUnavailable(): void {
    this.ready = false;
    this.unavailable = true;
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

    const setupAbort = new AbortController();
    this.initAbort = setupAbort;
    const timeout = window.setTimeout(() => setupAbort.abort(), SETUP_TIMEOUT_MS);

    const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (setupAbort.signal.aborted) {
        return Promise.reject(new Error("WebRTC loopback setup aborted"));
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new Error("WebRTC loopback setup aborted"));
        setupAbort.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => {
            setupAbort.signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            setupAbort.signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    };

    try {
      const context = new AudioContext();
      this.audioContext = context;
      const destination = context.createMediaStreamDestination();
      this.destination = destination;
      const track = destination.stream.getAudioTracks()[0];
      if (!track) {
        this.markUnavailable();
        return false;
      }

      const sender = new RTCPeerConnection();
      const receiver = new RTCPeerConnection();
      this.senderPc = sender;
      this.receiverPc = receiver;

      const remoteStreamReady = new Promise<MediaStream>((resolve) => {
        receiver.ontrack = (event) => {
          const stream = event.streams[0] ?? new MediaStream([event.track]);
          resolve(stream);
        };
      });

      sender.onicecandidate = (event) => {
        if (event.candidate && this.receiverPc === receiver) {
          void receiver.addIceCandidate(event.candidate).catch(() => undefined);
        }
      };
      receiver.onicecandidate = (event) => {
        if (event.candidate && this.senderPc === sender) {
          void sender.addIceCandidate(event.candidate).catch(() => undefined);
        }
      };

      const onConnectionLoss = () => {
        if (
          this.ready &&
          (isUnhealthyPeerState(this.senderPc) || isUnhealthyPeerState(this.receiverPc))
        ) {
          this.markUnavailable();
        }
      };
      sender.onconnectionstatechange = onConnectionLoss;
      sender.oniceconnectionstatechange = onConnectionLoss;
      receiver.onconnectionstatechange = onConnectionLoss;
      receiver.oniceconnectionstatechange = onConnectionLoss;

      sender.addTrack(track, destination.stream);
      const offer = await raceWithAbort(sender.createOffer());
      await raceWithAbort(sender.setLocalDescription(offer));
      await raceWithAbort(receiver.setRemoteDescription(offer));
      const answer = await raceWithAbort(receiver.createAnswer());
      await raceWithAbort(receiver.setLocalDescription(answer));
      await raceWithAbort(sender.setRemoteDescription(answer));

      const remoteStream = await raceWithAbort(remoteStreamReady);
      if (this.disposed || setupAbort.signal.aborted) {
        this.teardownGraph();
        return false;
      }

      const sinkAudio = new Audio();
      sinkAudio.autoplay = true;
      sinkAudio.setAttribute("playsinline", "true");
      sinkAudio.srcObject = remoteStream;
      this.sinkAudio = sinkAudio;

      await raceWithAbort(context.resume());
      await raceWithAbort(sinkAudio.play());

      if (
        this.disposed ||
        setupAbort.signal.aborted ||
        isUnhealthyPeerState(sender) ||
        isUnhealthyPeerState(receiver)
      ) {
        this.markUnavailable();
        return false;
      }

      this.ready = true;
      return true;
    } catch {
      if (this.disposed) {
        this.teardownGraph();
      } else {
        this.markUnavailable();
      }
      return false;
    } finally {
      window.clearTimeout(timeout);
      if (this.initAbort === setupAbort) {
        this.initAbort = null;
      }
    }
  }

  private teardownGraph(): void {
    if (this.sinkAudio) {
      this.sinkAudio.pause();
      this.sinkAudio.srcObject = null;
      this.sinkAudio = null;
    }
    if (this.senderPc) {
      this.senderPc.onconnectionstatechange = null;
      this.senderPc.oniceconnectionstatechange = null;
      this.senderPc.onicecandidate = null;
      this.senderPc.close();
      this.senderPc = null;
    }
    if (this.receiverPc) {
      this.receiverPc.onconnectionstatechange = null;
      this.receiverPc.oniceconnectionstatechange = null;
      this.receiverPc.onicecandidate = null;
      this.receiverPc.ontrack = null;
      this.receiverPc.close();
      this.receiverPc = null;
    }
    this.destination?.stream.getTracks().forEach((track) => track.stop());
    this.destination = null;
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
  }
}
