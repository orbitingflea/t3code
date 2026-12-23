import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  type ReadAloudSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SpokenCallPlaybackController,
  type SpokenCallPlaybackSnapshot,
} from "./spokenCallPlayback";

describe("SpokenCallPlaybackController", () => {
  it("pipelines the next sentence and invalidates prefetch when settings change mid-call", async () => {
    let settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openai-realtime",
      environmentId: EnvironmentId.make("env-1"),
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      speed: 1.35,
    };

    const requests: Array<{
      readonly text: string;
      readonly model: string;
      readonly speed: number;
      readonly signal: AbortSignal;
      readonly finish: () => void;
      readonly speeds: number[];
      stopped: boolean;
    }> = [];
    const snapshots: SpokenCallPlaybackSnapshot[] = [];

    const playback = new SpokenCallPlaybackController({
      getSettings: () => settings,
      onStateChange: (snapshot) => snapshots.push(snapshot),
      preparePlayback: async (text, currentSettings, signal): Promise<SpeechPlayback> => {
        const finished = Promise.withResolvers<void>();
        const entry = {
          text,
          model: currentSettings.model,
          speed: currentSettings.speed,
          signal,
          finish: finished.resolve,
          speeds: [] as number[],
          stopped: false,
        };
        requests.push(entry);
        return {
          play: async () => {},
          pause: () => {},
          stop: () => {
            entry.stopped = true;
            finished.resolve();
          },
          finished: finished.promise,
          setSpeed: (nextSpeed) => {
            entry.speeds.push(nextSpeed);
          },
        };
      },
    });

    playback.enqueue(["First sentence.", "Second sentence."]);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[0]!.text).toBe("First sentence.");
    expect(requests[0]!.model).toBe("gpt-realtime-2.1-mini");
    expect(requests[1]!.text).toBe("Second sentence.");
    expect(requests[1]!.model).toBe("gpt-realtime-2.1-mini");

    settings = {
      ...settings,
      model: "gpt-realtime-2.1",
      speed: 1.5,
    };
    playback.notifySettingsChanged();

    expect(requests[0]!.speeds).toEqual([1.5]);
    expect(requests[1]!.signal.aborted).toBe(true);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(requests[2]!.text).toBe("Second sentence.");
    expect(requests[2]!.model).toBe("gpt-realtime-2.1");
    expect(requests[2]!.speed).toBe(1.5);

    requests[0]!.finish();
    await vi.waitFor(() => {
      expect(playback.getSnapshot().status).toBe("speaking");
    });
    requests[2]!.finish();
    await vi.waitFor(() => {
      expect(playback.getSnapshot().status).toBe("idle");
    });
    expect(snapshots.some((s) => s.status === "speaking")).toBe(true);
    playback.dispose();
  });

  it("interrupts active playback, aborts prefetch, and discards queued sentences immediately", async () => {
    const settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openai-realtime",
      environmentId: EnvironmentId.make("env-1"),
      model: "gpt-realtime-2.1-mini",
      speed: 1.35,
    };

    const requests: Array<{
      readonly text: string;
      readonly signal: AbortSignal;
      stopped: boolean;
    }> = [];

    const playback = new SpokenCallPlaybackController({
      getSettings: () => settings,
      preparePlayback: async (text, _settings, signal): Promise<SpeechPlayback> => {
        const finished = Promise.withResolvers<void>();
        const entry = { text, signal, stopped: false };
        requests.push(entry);
        return {
          play: async () => {},
          pause: () => {},
          stop: () => {
            entry.stopped = true;
            finished.resolve();
          },
          finished: finished.promise,
        };
      },
    });

    playback.enqueue(["One.", "Two.", "Three."]);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });

    playback.interrupt();
    expect(playback.getSnapshot().status).toBe("idle");
    expect(playback.getSnapshot().queuedCount).toBe(0);
    expect(requests[0]!.stopped).toBe(true);
    expect(requests[1]!.signal.aborted).toBe(true);
    expect(requests).toHaveLength(2);

    playback.dispose();
  });
});
