import type { SpokenCallPcmOutput } from "./spokenCallPcmPlayback";

const SETUP_TIMEOUT_MS = 3_000;

function isUnhealthyPeerState(pc: RTCPeerConnection): boolean {
  return (
    pc.connectionState === "failed" ||
    pc.connectionState === "disconnected" ||
    pc.connectionState === "closed" ||
    pc.iceConnectionState === "failed" ||
    pc.iceConnectionState === "disconnected" ||
    pc.iceConnectionState === "closed"
  );
}

/** Plays `output` through a local WebRTC connection until `signal` aborts or `onLost` reports it gone. */
async function openLoopback(
  output: SpokenCallPcmOutput,
  signal: AbortSignal,
  onLost: () => void,
): Promise<void> {
  const loopbackInput = output.context.createMediaStreamDestination();
  const sender = new RTCPeerConnection();
  const receiver = new RTCPeerConnection();
  const sinkAudio = new Audio();
  signal.addEventListener("abort", () => {
    sinkAudio.onpause = null;
    sinkAudio.pause();
    sinkAudio.srcObject = null;
    sender.close();
    receiver.close();
    loopbackInput.stream.getTracks().forEach((track) => track.stop());
  });

  const remoteStream = new Promise<MediaStream>((resolve) => {
    receiver.ontrack = (event) => resolve(event.streams[0] ?? new MediaStream([event.track]));
  });
  const connections: Promise<void>[] = [];
  for (const [peer, other] of [
    [sender, receiver],
    [receiver, sender],
  ] as const) {
    peer.onicecandidate = ({ candidate }) => {
      if (candidate) void other.addIceCandidate(candidate).catch(() => undefined);
    };
    connections.push(
      new Promise((resolve) => {
        peer.onconnectionstatechange = peer.oniceconnectionstatechange = () => {
          if (isUnhealthyPeerState(peer)) onLost();
          else if (peer.connectionState === "connected") resolve();
        };
      }),
    );
  }

  for (const track of loopbackInput.stream.getAudioTracks()) {
    sender.addTrack(track, loopbackInput.stream);
  }
  const offer = await sender.createOffer();
  await sender.setLocalDescription(offer);
  await receiver.setRemoteDescription(offer);
  const answer = await receiver.createAnswer();
  await receiver.setLocalDescription(answer);
  await sender.setRemoteDescription(answer);
  const stream = await remoteStream;
  signal.throwIfAborted();

  sinkAudio.setAttribute("playsinline", "true");
  sinkAudio.srcObject = stream;
  await Promise.all([sinkAudio.play(), ...connections]);
  signal.throwIfAborted();
  sinkAudio.onpause = () => void sinkAudio.play().catch(onLost);
  output.destination.connect(loopbackInput);
}

/**
 * Routes HTMLAudioElement TTS output through a local WebRTC loopback (`RTCPeerConnection` pair)
 * so Chromium and Electron register the audio in their built-in AEC3 echo-cancellation reference.
 * When the loopback fails, prepared and playing speech moves to the speakers.
 */
export class WebRtcEchoCancelledAudioSink {
  private output: SpokenCallPcmOutput | null = null;
  private opening: Promise<void> | null = null;
  private readonly loopbackAbort = new AbortController();

  unlock(): Promise<void> {
    void this.output?.context.resume().catch(() => undefined);
    return (this.opening ??= this.open());
  }

  getPcmOutput(): SpokenCallPcmOutput | null {
    return this.output?.context.state === "running" ? this.output : null;
  }

  attachAudioElement(audio: HTMLAudioElement): (() => void) | null {
    const output = this.getPcmOutput();
    if (!output) return null;
    const source = output.context.createMediaElementSource(audio);
    source.connect(output.destination);
    return () => source.disconnect();
  }

  dispose(): void {
    this.loopbackAbort.abort();
    void this.output?.context.close().catch(() => undefined);
  }

  private async open(): Promise<void> {
    const timeout = AbortSignal.timeout(SETUP_TIMEOUT_MS);
    try {
      const context = new AudioContext();
      this.output = { context, destination: context.createGain() };
      context.onstatechange = () => {
        if (context.state === "suspended") {
          void context.resume().catch(() => undefined);
        }
      };
      await Promise.race([
        Promise.all([
          context.resume(),
          openLoopback(this.output, this.loopbackAbort.signal, () => this.playDirectly()),
        ]),
        new Promise((_, reject) => {
          timeout.addEventListener("abort", () => reject(timeout.reason));
        }),
      ]);
    } catch {
      this.playDirectly();
    }
  }

  private playDirectly(): void {
    if (this.loopbackAbort.signal.aborted) return;
    this.loopbackAbort.abort();
    this.output?.destination.disconnect();
    this.output?.destination.connect(this.output.context.destination);
  }
}
