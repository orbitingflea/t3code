import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { claimVoiceMicrophone, presentVoiceOwner } from "../../speech/voiceInputSession";
import { DockedLiveVoiceBar, GlobalLiveVoiceBar } from "./LiveVoiceCallBar";
import { LiveVoiceToggleButton } from "./LiveVoiceToggleButton";
import { LiveVoiceSessionController, type LiveVoiceSessionDeps } from "./liveVoiceSession";
import type { SileroVadFrame } from "./sileroVadClient";

const FRAME_SAMPLES = 512;

function frame(probability: number): SileroVadFrame {
  return { pcm: new Float32Array(FRAME_SAMPLES).fill(0.2), speechProbability: probability };
}

function createControllerHarness(overrides?: Partial<LiveVoiceSessionDeps>) {
  let emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null = null;
  const sent: Array<{ threadId: ThreadId; wavBytes: number }> = [];
  const drafted: Array<{ threadId: ThreadId; wavBytes: number }> = [];

  const controller = new LiveVoiceSessionController({
    prepareEndpoint: async () => {},
    fetchVadModel: async () => Uint8Array.from([1, 2, 3]),
    detectTurnEndpoint: async () => ({ complete: true }),
    createVadClient: async (options) => {
      emitFrames = options.onFrames;
      return {
        feedPcm: () => {},
        flush: async () => {},
        reset: () => {},
        dispose: () => {},
      };
    },
    startCapture: async () => ({
      start: () => {},
      pause: () => {},
      stop: async () => {},
      dispose: () => {},
    }),
    dispatchVoiceTurn: async ({ target, wav }) => {
      sent.push({ threadId: target.threadId, wavBytes: wav?.byteLength ?? 0 });
    },
    attachUtteranceToDraft: (target, wav) => {
      drafted.push({ threadId: target.threadId, wavBytes: wav.byteLength });
    },
    readSelectedText: () => undefined,
    claimMicrophone: () => () => {},
    notifyError: () => {},
    ...overrides,
  });

  return {
    controller,
    sent,
    drafted,
    emitSpeech: (count: number, probability = 0.9) => {
      emitFrames?.(Array.from({ length: count }, () => frame(probability)));
    },
  };
}

describe("Live voice UI", () => {
  it("toggles live voice, docks on the bound thread, floats when off-screen, and intercepts Esc only during speech", async () => {
    const h = createControllerHarness();
    const environmentId = EnvironmentId.make("env-ui-1");
    const threadId = ThreadId.make("thread-ui-1");
    const ownerKey = `${environmentId}:${threadId}`;
    const openDraftRoute = vi.fn();
    const modelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };

    let unpresent: (() => void) | null = presentVoiceOwner(ownerKey);
    using _owner = {
      [Symbol.dispose]() {
        unpresent?.();
        unpresent = null;
      },
    };

    await using screen = await render(
      <div>
        <GlobalLiveVoiceBar controller={h.controller} />
        <DockedLiveVoiceBar
          environmentId={environmentId}
          threadId={threadId}
          controller={h.controller}
        />
        <LiveVoiceToggleButton
          environmentId={environmentId}
          threadId={threadId}
          ownerKey={ownerKey}
          label="Design review"
          draftTarget={{ environmentId, threadId }}
          disabled={false}
          modelSelection={modelSelection}
          runtimeMode="full-access"
          draftSeed={{
            projectId: null,
            isLocalDraft: false,
            title: "Design review",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-22T00:00:00.000Z",
          }}
          openDraftRoute={openDraftRoute}
          controller={h.controller}
        />
      </div>,
    );

    const toggle = screen.getByRole("button", { name: "Start live voice" });
    await toggle.click();

    await expect.element(screen.getByRole("button", { name: "End live voice" })).toBeVisible();
    await expect.element(screen.getByText("Listening")).toBeVisible();
    expect(document.querySelector('[data-live-voice-bar="docked"]')).not.toBeNull();
    expect(document.querySelector('[data-live-voice-bar="floating"]')).toBeNull();

    // Esc during silence must not be intercepted so modals/menus still close normally.
    const silentEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(silentEscape);
    expect(silentEscape.defaultPrevented).toBe(false);

    // Esc while composing IME text must not be intercepted even while speaking.
    h.emitSpeech(20, 0.9);
    await expect.element(screen.getByText("Speaking")).toBeVisible();
    const composingEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      cancelable: true,
    });
    window.dispatchEvent(composingEscape);
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(h.drafted).toHaveLength(0);

    // Esc while speaking turns buffered speech into a draft and prevents default.
    const speechEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(speechEscape);
    expect(speechEscape.defaultPrevented).toBe(true);
    expect(h.drafted).toHaveLength(1);
    await expect.element(screen.getByText("Listening")).toBeVisible();

    // Switching away hides the docked bar (when unmounted) and shows the floating top bar with clickable title.
    unpresent?.();
    unpresent = null;
    await expect.element(screen.getByRole("button", { name: "Design review" })).toBeVisible();
    expect(document.querySelector('[data-live-voice-bar="floating"]')).not.toBeNull();

    await screen.getByRole("button", { name: "Design review" }).click();
    expect(openDraftRoute).toHaveBeenCalledOnce();

    // Mute and hang up controls work from the floating bar.
    await screen.getByRole("button", { name: "Mute live voice" }).first().click();
    await expect.element(screen.getByText("Muted").first()).toBeVisible();
    await screen.getByRole("button", { name: "Hang up live voice" }).first().click();
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();
    expect(document.querySelector('[data-live-voice-bar="floating"]')).toBeNull();
  });

  it("shows active-call send errors on the floating bar and reads fresh model choice after remount", async () => {
    const observedModels: string[] = [];
    let shouldFailSend = true;
    const h = createControllerHarness({
      dispatchVoiceTurn: async ({ target }) => {
        const opts = target.readSendOptions();
        if (opts) observedModels.push(opts.modelSelection.model);
        if (shouldFailSend) {
          shouldFailSend = false;
          throw new Error("Upload rejected");
        }
      },
    });
    const environmentId = EnvironmentId.make("env-ui-2");
    const otherEnvironmentId = EnvironmentId.make("env-ui-other");
    const threadId = ThreadId.make("thread-ui-2");
    const ownerKey = `${environmentId}:${threadId}`;
    const firstModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };
    const updatedModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4-codex",
    };

    const renderToggle = (modelSelection: ModelSelection) => (
      <div>
        <GlobalLiveVoiceBar controller={h.controller} />
        <DockedLiveVoiceBar
          environmentId={otherEnvironmentId}
          threadId={threadId}
          controller={h.controller}
        />
        <LiveVoiceToggleButton
          environmentId={environmentId}
          threadId={threadId}
          ownerKey={ownerKey}
          label="Backend audit"
          draftTarget={{ environmentId, threadId }}
          disabled={false}
          modelSelection={modelSelection}
          runtimeMode="full-access"
          draftSeed={{
            projectId: null,
            isLocalDraft: false,
            title: "Backend audit",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-22T00:00:00.000Z",
          }}
          openDraftRoute={() => {}}
          controller={h.controller}
        />
      </div>
    );

    await using screen = await render(renderToggle(firstModel));
    await screen.getByRole("button", { name: "Start live voice" }).click();

    // Different environment must not dock the call bar.
    expect(document.querySelector('[data-live-voice-bar="docked"]')).toBeNull();
    expect(document.querySelector('[data-live-voice-bar="floating"]')).not.toBeNull();

    // Unmount and update the thread's composer draft store model selection (simulating switching models and leaving the thread).
    await screen.rerender(<GlobalLiveVoiceBar controller={h.controller} />);
    useComposerDraftStore.getState().setModelSelection({ environmentId, threadId }, updatedModel);

    // Trigger a failed utterance send while off-screen (floating bar visible) and verify error + dismiss.
    try {
      h.emitSpeech(20, 0.9);
      await screen.getByRole("button", { name: "Mute live voice" }).click();
      await expect.element(screen.getByText(/Upload rejected/)).toBeVisible();
      expect(observedModels).toEqual(["gpt-5.4-codex"]);
      await screen.getByRole("button", { name: "Dismiss error" }).click();
      await expect.element(screen.getByText("Muted")).toBeVisible();

      await screen.getByRole("button", { name: "Hang up live voice" }).click();
    } finally {
      useComposerDraftStore.getState().setModelSelection({ environmentId, threadId }, null);
    }
  });

  it("stops an active voice microphone claim when another browser tab claims the microphone", async () => {
    let stopped = 0;
    const claim = claimVoiceMicrophone({
      stop: () => {
        stopped += 1;
      },
    });
    const release = typeof claim === "function" ? claim : await claim;
    expect(release).not.toBeNull();

    const remoteTabChannel = new BroadcastChannel("t3-voice-microphone");
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
      remoteTabChannel.postMessage({ type: "claim", tabId: "remote-tab-id" });
      await vi.waitFor(() => {
        expect(stopped).toBe(1);
      });
    } finally {
      remoteTabChannel.close();
      release?.();
    }
  });
});
