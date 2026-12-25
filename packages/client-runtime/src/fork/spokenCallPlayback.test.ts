import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SpokenCallPlaybackController,
  type SpokenCallPlaybackSnapshot,
  type SpokenCallSpeechPlayback,
} from "./spokenCallPlayback.ts";
import type { SpokenCallSpeechSettings } from "./spokenCallSpeech.ts";

const CLOUD_SETTINGS: SpokenCallSpeechSettings = {
  ...DEFAULT_READ_ALOUD_SETTINGS,
  provider: "openai-realtime",
  environmentId: EnvironmentId.make("env-1"),
  model: "gpt-realtime-2.1-mini",
  voice: "marin",
  speed: 1,
};

describe("SpokenCallPlaybackController", () => {
  it("reports speaking only after play() starts and drops to synthesizing while buffering", async () => {
    const playGate = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const snapshots: SpokenCallPlaybackSnapshot[] = [];
    const playbackState: { emit: ((playing: boolean) => void) | null } = { emit: null };
    let playCalled = false;

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      onStateChange: (snapshot) => snapshots.push(snapshot),
      preparePlayback: async (): Promise<SpokenCallSpeechPlayback> => ({
        play: async () => {
          playCalled = true;
          await playGate.promise;
        },
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
        playingState: (listener) => {
          playbackState.emit = listener;
          return () => {
            playbackState.emit = null;
          };
        },
      }),
    });

    const utterance = controller.playUtterance(["Hello there."]);
    await vi.waitFor(() => {
      expect(playCalled).toBe(true);
    });
    expect(controller.getSnapshot().status).toBe("synthesizing");

    playGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe("synthesizing");

    playbackState.emit?.(true);
    expect(controller.getSnapshot().status).toBe("speaking");

    playbackState.emit?.(false);
    expect(controller.getSnapshot().status).toBe("synthesizing");

    playbackState.emit?.(true);
    expect(controller.getSnapshot().status).toBe("speaking");

    finished.resolve();
    expect(await utterance).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    expect(snapshots.map((snapshot) => snapshot.status)).toEqual([
      "synthesizing",
      "speaking",
      "synthesizing",
      "speaking",
      "idle",
    ]);
    controller.dispose();
  });

  it("starts subsequent utterances even if an interrupted playback leaves play() pending", async () => {
    const requests: string[] = [];
    let firstPlayCalled = false;
    let firstStopped = false;
    const secondFinished = Promise.withResolvers<void>();

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      preparePlayback: async (text): Promise<SpokenCallSpeechPlayback> => {
        requests.push(text);
        if (requests.length === 1) {
          const finished = Promise.withResolvers<void>();
          return {
            play: () => {
              firstPlayCalled = true;
              return new Promise<void>(() => {});
            },
            pause: () => {},
            stop: () => {
              firstStopped = true;
              finished.resolve();
            },
            finished: finished.promise,
          };
        }
        return {
          play: async () => {},
          pause: () => {},
          stop: () => secondFinished.resolve(),
          finished: secondFinished.promise,
        };
      },
    });

    const first = controller.playUtterance(["Blocked reply."]);
    await vi.waitFor(() => {
      expect(firstPlayCalled).toBe(true);
    });
    expect(controller.getSnapshot().status).toBe("synthesizing");

    expect(controller.interrupt("barge_in")).toBe(0);
    expect(firstStopped).toBe(true);
    expect(await first).toEqual({
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "barge_in",
    });

    const second = controller.playUtterance(["Next reply."]);
    await vi.waitFor(() => {
      expect(requests).toEqual(["Blocked reply.", "Next reply."]);
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    secondFinished.resolve();
    expect(await second).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    controller.dispose();
  });
});
