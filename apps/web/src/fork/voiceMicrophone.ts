export interface VoiceMicrophoneOwner {
  readonly stop: () => Promise<void> | void;
}

const VOICE_MICROPHONE = "t3-voice-microphone";

let stoppingOwner: Promise<void> = Promise.resolve();

/**
 * Stops the current microphone owner, in this tab or another, and resolves once the microphone is
 * free. The result releases it, or is null when a newer claim took over first.
 */
export function claimVoiceMicrophone(owner: VoiceMicrophoneOwner): Promise<(() => void) | null> {
  // Plain HTTP pages have neither Web Locks nor a microphone, so capture reports the failure.
  if (!navigator.locks) return Promise.resolve(() => {});
  const takeover = new AbortController();
  const channel = new BroadcastChannel(VOICE_MICROPHONE);
  channel.addEventListener("message", () => takeover.abort());
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  channel.postMessage("claim");
  return new Promise((resolve) => {
    void navigator.locks
      .request(VOICE_MICROPHONE, { signal: takeover.signal }, async () => {
        await stoppingOwner;
        if (takeover.signal.aborted) return resolve(null);
        await new Promise<void>((unlock) => {
          const release = () => {
            channel.close();
            unlock();
          };
          takeover.signal.addEventListener("abort", () => {
            stoppingOwner = Promise.resolve(owner.stop())
              .catch(() => undefined)
              .then(release);
          });
          resolve(release);
        });
      })
      .catch(() => resolve(null))
      .finally(() => channel.close());
  });
}
