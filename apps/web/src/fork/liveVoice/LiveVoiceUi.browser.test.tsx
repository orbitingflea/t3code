import {
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  LiveVoiceSessionController,
  type LiveVoiceSessionDeps,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { resolveSpokenCallSpeechSettings } from "@t3tools/client-runtime/fork/spoken-call-speech";
import "~/index.css";

import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
} from "@t3tools/contracts/readAloud";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { render } from "../../../test/render";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
} from "../../components/chat/timelineRowContext";
import { SpokenMessageTimelineRow } from "./SpokenMessageTimelineRow";
import { SpokenCallSettingsPopover } from "./SpokenCallSettingsPopover";
import { prepareSpokenCallPcmPlayback } from "./spokenCallPcmPlayback";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
  updateClientSettings,
} from "../../hooks/useSettings";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { claimVoiceMicrophone } from "../voiceMicrophone";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { DockedLiveVoiceBar, GlobalLiveVoiceBar } from "./LiveVoiceCallBar";
import { ComposerVoiceModeButton } from "./ComposerVoiceModeButton";
import { COMPOSER_VOICE_MODE_STORAGE_KEY } from "./composerVoiceMode";
import { LiveVoiceToggleButton } from "./LiveVoiceToggleButton";
import { createLiveVoiceTarget } from "./liveVoiceTarget";
import { showLiveVoiceComposer, useLiveVoiceFollow } from "./liveVoiceFollow";
import { createDefaultLiveVoiceSessionDeps } from "./liveVoiceDelivery";
import type { LiveVoiceSendOptions, LiveVoiceTarget } from "./liveVoiceSession";
import type { SileroVadFrame } from "./sileroVadClient";

const FRAME_SAMPLES = 512;

function frame(probability: number): SileroVadFrame {
  return { pcm: new Float32Array(FRAME_SAMPLES).fill(0.2), speechProbability: probability };
}

function createControllerHarness(overrides?: Partial<LiveVoiceSessionDeps<LiveVoiceTarget>>) {
  let emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null = null;
  const sent: Array<{ threadId: ThreadId; wavBytes: number }> = [];
  const drafted: Array<{ threadId: ThreadId; wavBytes: number }> = [];

  const controller = new LiveVoiceSessionController<LiveVoiceTarget>({
    ...createDefaultLiveVoiceSessionDeps(),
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
    observeSelection: () => ({ flush: () => {}, stop: () => {} }),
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

    let unpresent: (() => void) | null = showLiveVoiceComposer({
      key: ownerKey,
      follow: () => undefined,
    });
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
          disabledReason={null}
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
          disabledReason={null}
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

  it("keeps live voice in the thread on screen that was opened or typed in last", async () => {
    const h = createControllerHarness();
    const environmentId = EnvironmentId.make("env-ui-follow");
    const targetInput = (id: string) => {
      const threadId = ThreadId.make(id);
      return {
        environmentId,
        threadId,
        ownerKey: `${environmentId}:${threadId}`,
        label: id,
        draftTarget: { environmentId, threadId },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
        runtimeMode: "full-access" as const,
        draftSeed: {
          projectId: null,
          isLocalDraft: false,
          title: id,
          branch: null,
          worktreePath: null,
          createdAt: "2026-12-22T00:00:00.000Z",
        },
        openDraftRoute: () => {},
      };
    };
    function Pane({
      id,
      available = true,
      shown = true,
    }: {
      id: string;
      available?: boolean;
      shown?: boolean;
    }) {
      const onFocus = useLiveVoiceFollow({
        target: targetInput(id),
        available,
        shown,
        controller: h.controller,
      });
      return <input aria-label={id} onFocus={onFocus} />;
    }
    const liveThread = () => h.controller.getSnapshot().target?.threadId;

    const popoutFrame = document.createElement("iframe");
    document.body.appendChild(popoutFrame);
    using _popoutFrame = {
      [Symbol.dispose]() {
        popoutFrame.remove();
      },
    };
    const popoutWindow = popoutFrame.contentWindow!;

    await using screen = await render(<Pane id="a" />);
    const target = createLiveVoiceTarget(targetInput("a"));
    await h.controller.start(target!);

    await screen.rerender(<Pane id="b" />);
    expect(liveThread()).toBe("b");

    await screen.rerender([<Pane key="main" id="b" />, <Pane key="side" id="side" />]);
    expect(liveThread()).toBe("side");
    await screen.getByRole("textbox", { name: "b" }).click();
    expect(liveThread()).toBe("b");

    h.emitSpeech(20);
    await screen.rerender([
      <Pane key="main" id="b" shown={false} />,
      <Pane key="side" id="side" shown={false} />,
    ]);
    expect(liveThread()).toBe("b");
    expect(h.sent).toEqual([]);
    await screen.rerender([
      <Pane key="main" id="b" shown={true} />,
      <Pane key="side" id="side" shown={true} />,
    ]);
    expect(liveThread()).toBe("b");
    expect(h.sent).toEqual([]);

    await screen.rerender([
      <Pane key="main" id="b" available={false} />,
      <Pane key="side" id="side" available={false} />,
    ]);
    await screen.rerender([
      <Pane key="main" id="b" available={false} />,
      <Pane key="side" id="side" available={true} />,
    ]);
    expect(liveThread()).toBe("b");
    expect(h.sent).toEqual([]);
    await screen.rerender([
      <Pane key="main" id="b" available={true} />,
      <Pane key="side" id="side" available={true} />,
    ]);
    expect(liveThread()).toBe("b");

    await screen.getByRole("textbox", { name: "side" }).click();
    expect(liveThread()).toBe("side");
    await screen.rerender([
      <Pane key="main" id="b" shown={false} />,
      <Pane key="side" id="side" shown={false} />,
    ]);
    expect(liveThread()).toBe("side");
    await screen.rerender([
      <Pane key="main" id="b" shown={true} />,
      <Pane key="side" id="side" shown={true} />,
    ]);
    expect(liveThread()).toBe("side");

    await screen.rerender([<Pane key="main" id="b" />]);
    expect(liveThread()).toBe("b");

    await screen.rerender([
      <Pane key="main" id="d" />,
      <Pane key="side" id="side-unavail" available={false} />,
    ]);
    expect(liveThread()).toBe("d");

    // Falling back to the main thread when switching to a temporarily unavailable side chat must
    // not outrank that side chat once it becomes available.
    await screen.rerender([<Pane key="main" id="d" />, <Pane key="side" id="side-a" />]);
    expect(liveThread()).toBe("side-a");
    await screen.rerender([
      <Pane key="main" id="d" />,
      <Pane key="side" id="side-loading" available={false} />,
    ]);
    expect(liveThread()).toBe("d");
    await screen.rerender([
      <Pane key="main" id="d" />,
      <Pane key="side" id="side-loading" available={true} />,
    ]);
    expect(liveThread()).toBe("side-loading");

    await screen.rerender([
      <Pane key="main" id="d" />,
      <Pane key="side" id="side" />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    await screen.getByRole("textbox", { name: "d" }).click();
    expect(liveThread()).toBe("d");
    const sentBeforeModal = h.sent.length;
    h.emitSpeech(20);
    await screen.rerender([
      <Pane key="main" id="d" shown={false} />,
      <Pane key="side" id="side" shown={false} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    expect(h.sent).toHaveLength(sentBeforeModal);
    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <Pane key="side" id="side" shown={true} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    expect(h.sent).toHaveLength(sentBeforeModal);

    await screen.rerender([
      <Pane key="main" id="d" shown={false} />,
      <Pane key="side" id="side" shown={false} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    await screen.getByRole("textbox", { name: "popout" }).click();
    expect(liveThread()).toBe("popout");
    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <Pane key="side" id="side" shown={true} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("popout");

    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("popout");

    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <Pane key="side" id="side" />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("side");
    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    const sentBeforeReturn = h.sent.length;
    h.emitSpeech(20);
    await screen.rerender([
      <Pane key="main" id="d" shown={false} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    expect(h.sent).toHaveLength(sentBeforeReturn);
    await screen.rerender([
      <Pane key="main" id="d" shown={true} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    expect(h.sent).toHaveLength(sentBeforeReturn);

    await screen.getByRole("textbox", { name: "d" }).click();
    expect(liveThread()).toBe("d");
    await screen.rerender([
      <Pane key="main" id="c" available={false} />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");
    await screen.rerender([
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="popout" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("d");

    await screen.rerender([<Pane key="main" id="d" />, <Pane key="side" id="side" />]);
    expect(liveThread()).toBe("side");
    await screen.rerender([
      <Pane key="main" id="d" />,
      <OwnerWindowContext key="popout" value={popoutWindow}>
        <Pane id="side" />
      </OwnerWindowContext>,
    ]);
    expect(liveThread()).toBe("side");

    // Pages without a composer, and threads that cannot take speech, leave it where it was.
    await screen.rerender(<Pane id="d" />);
    expect(liveThread()).toBe("d");
    await screen.rerender(<Pane id="c" available={false} />);
    expect(liveThread()).toBe("d");
    await screen.rerender(null);
    expect(liveThread()).toBe("d");
    expect(h.controller.getSnapshot().phase).toBe("listening");
    await h.controller.hangUp();
  });

  it("blocks active-call voice dispatch when an empty server thread selects a new worktree (#1368)", async () => {
    const h = createControllerHarness();
    const environmentId = EnvironmentId.make("env-ui-worktree-block");
    const threadA = ThreadId.make("thread-ui-worktree-a");
    const threadB = ThreadId.make("thread-ui-worktree-b");
    const targetInput = (threadId: ThreadId, createBlockReason: string | null) => ({
      environmentId,
      threadId,
      ownerKey: `${environmentId}:${threadId}`,
      label: "Empty server thread",
      draftTarget: { environmentId, threadId },
      createBlockReason,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
      runtimeMode: "full-access" as const,
      draftSeed: {
        projectId: null,
        isLocalDraft: false,
        title: "Empty server thread",
        branch: null,
        worktreePath: null,
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      openDraftRoute: () => {},
    });
    function Pane(props: {
      readonly threadId?: ThreadId;
      readonly createBlockReason: string | null;
      readonly available?: boolean;
      readonly shown?: boolean;
    }) {
      useLiveVoiceFollow({
        target: targetInput(props.threadId ?? threadA, props.createBlockReason),
        available: props.available ?? props.createBlockReason === null,
        shown: props.shown ?? true,
        controller: h.controller,
      });
      return null;
    }

    await using screen = await render(<Pane createBlockReason={null} />);
    const target = createLiveVoiceTarget(targetInput(threadA, null))!;
    await h.controller.start(target, { mode: "spoken" });
    expect(target.readSendOptions()).not.toBeNull();

    const blockReason = "Send a first message from the composer to create the worktree first.";
    await screen.rerender(<Pane createBlockReason={blockReason} />);
    expect(target.readSendOptions()).toBeNull();

    // Preparing the worktree clears createBlockReason while keeping available false; stay blocked.
    await screen.rerender(<Pane createBlockReason={null} available={false} />);
    expect(target.readSendOptions()).toBeNull();

    // Switching the unkeyed ChatView to another server thread must not drop A's pending block.
    await screen.rerender(<Pane threadId={threadB} createBlockReason={null} available={true} />);
    expect(target.readSendOptions()).toBeNull();

    // Returning to A in Local mode clears the block.
    await screen.rerender(<Pane threadId={threadA} createBlockReason={null} available={true} />);
    expect(target.readSendOptions()).not.toBeNull();
    await h.controller.hangUp();
  });

  it("hands the microphone over only after its previous owner stopped (#1347)", async () => {
    const events: string[] = [];
    const releaseFirst = await claimVoiceMicrophone({
      stop: () => void events.push("stopping"),
    });

    const superseded = claimVoiceMicrophone({ stop: () => {} });
    const next = claimVoiceMicrophone({ stop: () => {} }).then((release) => {
      events.push("claimed");
      return release;
    });
    expect(await superseded).toBeNull();
    expect(events).toEqual(["stopping"]);

    events.push("stopped");
    releaseFirst?.();
    const release = await next;
    expect(events).toEqual(["stopping", "stopped", "claimed"]);
    release?.();
  });

  it("uses the composer fallback model instead of a disabled stored draft provider (#1364)", async () => {
    const observedOptions: LiveVoiceSendOptions[] = [];
    const h = createControllerHarness({
      dispatchVoiceTurn: async ({ target }) => {
        const opts = target.readSendOptions();
        if (opts) observedOptions.push(opts);
      },
    });
    const environmentId = EnvironmentId.make("env-ui-1364");
    const threadId = ThreadId.make("thread-ui-1364");
    const disabledInstanceId = ProviderInstanceId.make("disabled-provider");
    const fallbackInstanceId = ProviderInstanceId.make("fallback-provider");
    const disabledProvider: ServerProvider = {
      instanceId: disabledInstanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Disabled Provider",
      enabled: false,
      installed: true,
      version: "1.0.0",
      status: "disabled",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-22T00:00:00.000Z",
      models: [
        {
          slug: "disabled-model",
          name: "Disabled Model",
          isCustom: false,
          supportsAudioInput: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const fallbackProvider: ServerProvider = {
      instanceId: fallbackInstanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Fallback Provider",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-22T00:00:00.000Z",
      models: [
        {
          slug: "fallback-model",
          name: "Fallback Model",
          isCustom: false,
          supportsAudioInput: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>([
      disabledProvider,
      fallbackProvider,
    ]);
    const settingsAtom = Atom.make<ServerSettings | null>({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [disabledInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        [fallbackInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    });
    const providersSpy = vi
      .spyOn(serverEnvironment, "providersValueAtom")
      .mockReturnValue(providersAtom);
    const settingsSpy = vi
      .spyOn(serverEnvironment, "settingsValueAtom")
      .mockReturnValue(settingsAtom);

    useComposerDraftStore
      .getState()
      .setModelSelection(
        { environmentId, threadId },
        { instanceId: disabledInstanceId, model: "disabled-model" },
      );

    try {
      await using screen = await render(
        <LiveVoiceToggleButton
          environmentId={environmentId}
          threadId={threadId}
          ownerKey={`${environmentId}:${threadId}`}
          label="Fallback test"
          draftTarget={{ environmentId, threadId }}
          disabledReason={null}
          modelSelection={{ instanceId: fallbackInstanceId, model: "fallback-model" }}
          runtimeMode="full-access"
          draftSeed={{
            projectId: null,
            isLocalDraft: false,
            title: "Fallback test",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-22T00:00:00.000Z",
          }}
          openDraftRoute={() => {}}
          controller={h.controller}
        />,
      );

      await screen.getByRole("button", { name: "Start live voice" }).click();
      h.emitSpeech(20, 0.9);
      await h.controller.hangUp();

      await vi.waitFor(() => {
        expect(observedOptions).toHaveLength(1);
      });
      expect(observedOptions[0]!.modelSelection.instanceId).toBe(fallbackInstanceId);
      expect(observedOptions[0]!.modelSelection.model).toBe("fallback-model");
    } finally {
      providersSpy.mockRestore();
      settingsSpy.mockRestore();
      useComposerDraftStore.getState().setModelSelection({ environmentId, threadId }, null);
    }
  });

  it("reads updated permissions from the server thread key after a draft is promoted (#1365)", async () => {
    const observedOptions: LiveVoiceSendOptions[] = [];
    const h = createControllerHarness({
      dispatchVoiceTurn: async ({ target }) => {
        const opts = target.readSendOptions();
        if (opts) {
          observedOptions.push(opts);
          opts.onDispatched?.();
        }
      },
    });
    const environmentId = EnvironmentId.make("env-ui-1365");
    const projectId = ProjectId.make("project-ui-1365");
    const threadId = ThreadId.make("thread-ui-1365");
    const draftId = DraftId.make("draft-ui-1365");
    const modelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };

    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId("logical-1365", { environmentId, projectId }, draftId, {
      threadId,
      runtimeMode: "full-access",
    });
    store.setRuntimeMode(draftId, "full-access");

    try {
      await using screen = await render(
        <LiveVoiceToggleButton
          environmentId={environmentId}
          threadId={threadId}
          ownerKey={draftId}
          label="Promoted draft"
          draftTarget={draftId}
          disabledReason={null}
          modelSelection={modelSelection}
          runtimeMode="full-access"
          draftSeed={{
            projectId,
            isLocalDraft: true,
            title: "Promoted draft",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-22T00:00:00.000Z",
          }}
          openDraftRoute={() => {}}
          controller={h.controller}
        />,
      );

      await screen.getByRole("button", { name: "Start live voice" }).click();

      const latestStore = useComposerDraftStore.getState();
      latestStore.markDraftThreadPromoting(draftId, { environmentId, threadId });
      latestStore.finalizePromotedDraftThread(draftId);
      useComposerDraftStore
        .getState()
        .setRuntimeMode({ environmentId, threadId }, "approval-required");

      h.emitSpeech(20, 0.9);
      await h.controller.hangUp();

      await vi.waitFor(() => {
        expect(observedOptions).toHaveLength(1);
      });
      expect(observedOptions[0]!.runtimeMode).toBe("approval-required");
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
      useComposerDraftStore.getState().setRuntimeMode({ environmentId, threadId }, undefined);
    }
  });

  it("starts a spoken voice call from the third phone button, supports mid-call audio settings, and stops playback on click or Esc", async () => {
    const callbacks: {
      playbackState:
        | ((snapshot: {
            readonly status: "idle" | "synthesizing" | "speaking";
            readonly usesSystemVoice: boolean;
            readonly queuedCount: number;
            readonly error: string | null;
          }) => void)
        | null;
    } = { playbackState: null };
    let interrupts = 0;
    let settingsChanges = 0;

    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    const h = createControllerHarness({
      createSpokenPlayback: ({ onStateChange }) => {
        callbacks.playbackState = onStateChange;
        return {
          playUtterance: async (sentences) => ({
            outcome: "completed",
            spokenSentenceCount: sentences.length,
          }),
          interrupt: () => {
            interrupts += 1;
            return 0;
          },
          notifySettingsChanged: () => {
            settingsChanges += 1;
          },
          dispose: () => {},
        };
      },
      connectSpokenCall: () => ({
        setUserSpeaking: () => {},
        reportPlayback: () => {},
        dispose: () => {},
      }),
    });
    const environmentId = EnvironmentId.make("env-spoken-1");
    const target = new PrimaryConnectionTarget({
      environmentId,
      label: "Mac Studio",
      httpBaseUrl: window.location.origin,
      wsBaseUrl: "ws://localhost",
    });
    const preparedAtom = Atom.make(
      Option.some<PreparedConnection>({
        ...target,
        target,
        httpAuthorization: null,
        socketUrl: "ws://localhost/ws",
      }),
    );
    const sessionAtom = Atom.make(
      AsyncResult.success({
        authenticated: true,
        scopes: [AuthOrchestrationOperateScope],
      } as unknown as AuthSessionState),
    );
    let hostAuth = false;
    let installedLocal = false;
    const realFetch = globalThis.fetch;
    using _prepared = vi
      .spyOn(environmentSession, "preparedConnectionValueAtom")
      .mockReturnValue(preparedAtom);
    using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (pathname === "/api/voice/synthesis/openai-realtime/models")
        return Promise.resolve(
          Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, hostAuthAvailable: hostAuth }),
        );
      if (pathname === "/api/voice/synthesis/local/models") {
        const install = (installed: boolean) => ({
          state: installed ? "installed" : "downloadable",
          size: 10,
        });
        return Promise.resolve(
          Response.json({
            ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
            supportsModelSelection: true,
            defaultModel: "kokoro",
            models: [
              { id: "kokoro", name: "Kokoro", voices: ["af"], install: install(false) },
              {
                id: "supertonic",
                name: "Supertonic",
                voices: ["s1"],
                install: install(installedLocal),
              },
            ],
          }),
        );
      }
      if (pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: false }));
      return realFetch(input, init);
    });
    const threadId = ThreadId.make("thread-spoken-1");
    const ownerKey = `${environmentId}:${threadId}`;
    const modelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };

    const unpresent = showLiveVoiceComposer({
      key: ownerKey,
      follow: () => undefined,
    });
    using _owner = {
      [Symbol.dispose]() {
        unpresent();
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
          label="Spoken call"
          draftTarget={{ environmentId, threadId }}
          disabledReason={null}
          modelSelection={modelSelection}
          runtimeMode="full-access"
          draftSeed={{
            projectId: null,
            isLocalDraft: false,
            title: "Spoken call",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-23T00:00:00.000Z",
          }}
          openDraftRoute={() => {}}
          controller={h.controller}
        />
        <LiveVoiceToggleButton
          mode="spoken"
          environmentId={environmentId}
          threadId={threadId}
          ownerKey={ownerKey}
          label="Spoken call"
          draftTarget={{ environmentId, threadId }}
          disabledReason={null}
          modelSelection={modelSelection}
          runtimeMode="full-access"
          draftSeed={{
            projectId: null,
            isLocalDraft: false,
            title: "Spoken call",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-23T00:00:00.000Z",
          }}
          openDraftRoute={() => {}}
          controller={h.controller}
        />
      </div>,
    );

    try {
      await screen.getByRole("button", { name: "Start voice call" }).click();
      await expect.element(screen.getByRole("button", { name: "End voice call" })).toBeVisible();

      // Mid-call settings popover refuses unusable engines, picks installed non-default local models, and requires confirmation for cloud.
      await screen.getByRole("button", { name: "Voice call audio settings" }).click();
      const engineSelect = page.getByRole("combobox", { name: "Voice call speech engine" });
      await expect.element(engineSelect).toBeVisible();

      await engineSelect.click();
      await page.getByRole("option", { name: "OpenAI Realtime", exact: true }).click();
      await expect
        .element(page.getByText(/No OpenAI credentials or API key are configured/))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(page.getByRole("button", { name: "Use OpenAI Realtime" }).query()).toBeNull();
      expect(getClientSettings().readAloud.provider).toBe("off");

      await engineSelect.click();
      await page.getByRole("option", { name: "Local model" }).click();
      await expect
        .element(page.getByText(/Download a local speech model on Mac Studio/))
        .toBeVisible();
      expect(getClientSettings().readAloud.provider).toBe("off");

      installedLocal = true;
      await page.getByRole("button", { name: "Retry" }).click();
      await vi.waitFor(() => {
        expect(settingsChanges).toBe(1);
      });
      expect(getClientSettings().readAloud).toMatchObject({
        provider: "local",
        environmentId,
        model: "supertonic",
      });
      await expect.element(page.getByRole("combobox", { name: "Voice call voice" })).toBeEnabled();

      hostAuth = true;
      await engineSelect.click();
      await page.getByRole("option", { name: "OpenAI Realtime", exact: true }).click();
      expect(getClientSettings().readAloud.provider).toBe("local");
      await expect.element(page.getByRole("button", { name: "Use OpenAI Realtime" })).toBeVisible();
      expect(page.getByRole("combobox", { name: "Voice call voice" }).query()).toBeNull();
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect.element(page.getByRole("combobox", { name: "Voice call voice" })).toBeVisible();

      await engineSelect.click();
      await page.getByRole("option", { name: "OpenAI Realtime", exact: true }).click();
      await page.getByRole("button", { name: "Use OpenAI Realtime" }).click();
      await vi.waitFor(() => {
        expect(settingsChanges).toBe(2);
      });
      expect(getClientSettings().readAloud).toMatchObject({
        provider: "openai-realtime",
        model: "gpt-realtime-2.1",
      });

      await expect
        .element(page.getByRole("combobox", { name: "Voice call speech speed" }))
        .toBeVisible();
      await page.getByRole("combobox", { name: "Voice call speech speed" }).click();
      await page.getByRole("option", { name: "1.5×" }).click();
      await vi.waitFor(() => {
        expect(settingsChanges).toBe(3);
      });
      expect(getClientSettings().readAloud.speed).toBe(1.5);

      // Escape while the settings popover is open must dismiss the popover instead of interrupting speech.
      callbacks.playbackState?.({
        status: "speaking",
        usesSystemVoice: false,
        queuedCount: 0,
        error: null,
      });
      await expect.element(screen.getByText("Assistant speaking")).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect
        .element(page.getByRole("combobox", { name: "Voice call speech engine" }))
        .not.toBeInTheDocument();
      expect(interrupts).toBe(0);
      await expect.element(screen.getByRole("button", { name: "Stop speaking" })).toBeVisible();

      // Clicking Stop speaking interrupts playback without hanging up.
      await screen.getByRole("button", { name: "Stop speaking" }).click();
      expect(interrupts).toBe(1);
      await expect.element(screen.getByText("Listening")).toBeVisible();

      // Esc while assistant is speaking also interrupts playback.
      callbacks.playbackState?.({
        status: "speaking",
        usesSystemVoice: false,
        queuedCount: 0,
        error: null,
      });
      await expect.element(screen.getByText("Assistant speaking")).toBeVisible();
      const escEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(escEvent);
      expect(escEvent.defaultPrevented).toBe(true);
      expect(interrupts).toBe(2);
      await expect.element(screen.getByText("Listening")).toBeVisible();

      callbacks.playbackState?.({
        status: "speaking",
        usesSystemVoice: false,
        queuedCount: 0,
        error: null,
      });
      await expect.element(screen.getByText("Assistant speaking")).toBeVisible();
      h.emitSpeech(4, 0.9);
      expect(h.controller.getSnapshot().phase).toBe("speaking");
      expect(h.controller.getSnapshot().assistantPlayback).toBe("speaking");
      const noiseOverlapEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(noiseOverlapEscape);
      expect(noiseOverlapEscape.defaultPrevented).toBe(true);
      expect(interrupts).toBe(3);
      expect(h.drafted).toHaveLength(0);
      expect(h.controller.getSnapshot().assistantPlayback).toBe("idle");
      await expect.element(screen.getByText("Listening")).toBeVisible();

      callbacks.playbackState?.({
        status: "speaking",
        usesSystemVoice: false,
        queuedCount: 0,
        error: null,
      });
      await expect.element(screen.getByText("Assistant speaking")).toBeVisible();
      h.emitSpeech(6, 0.9);
      h.emitSpeech(4, 0.05);
      h.emitSpeech(6, 0.9);
      h.emitSpeech(4, 0.05);
      h.emitSpeech(6, 0.9);
      expect(h.controller.getSnapshot().hasBufferedSpeech).toBe(true);
      expect(h.controller.getSnapshot().assistantPlayback).toBe("speaking");
      const speechOverlapEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(speechOverlapEscape);
      expect(speechOverlapEscape.defaultPrevented).toBe(true);
      expect(interrupts).toBe(4);
      expect(h.drafted).toHaveLength(1);
      expect(h.controller.getSnapshot().assistantPlayback).toBe("idle");
      await expect.element(screen.getByText("Listening")).toBeVisible();

      await screen.getByRole("button", { name: "Hang up live voice" }).click();
      await expect.element(screen.getByRole("button", { name: "Start voice call" })).toBeVisible();
    } finally {
      __resetClientSettingsPersistenceForTests();
    }
  });

  it("renders spoken calls as Markdown with the cutoff marker in place", async () => {
    const environmentId = EnvironmentId.make("env-spoken");
    const threadId = ThreadId.make("thread-spoken");
    const timelineRowContext: TimelineRowSharedState = {
      stale: false,
      pendingApprovals: new Map(),
      respondingRequestIds: [],
      canOperateThread: false,
      onRespondToApproval: undefined,
      onCiteAssistantText: undefined,
      onAskAssistantTextInSideChat: undefined,
      citationRequest: null,
      onReplyToResponse: undefined,
      listRef: { current: null },
      timestampFormat: "locale",
      routeThreadKey: `${environmentId}:${threadId}`,
      threadRef: { environmentId, threadId },
      readAloudEnabled: false,
      markdownCwd: undefined,
      resolvedTheme: "light",
      workspaceRoot: undefined,
      skills: [],
      runs: [],
      activeThreadEnvironmentId: environmentId,
      onRevertToTurnCount: () => {},
      onUseArtifactTemplate: () => {},
      onSendAppMessage: undefined,
      onAppFullscreenChange: () => {},
      onRunShellCommand: undefined,
      findActive: false,
      onImageExpand: () => {},
      onOpenToolDiff: undefined,
      renderHtmlRender: undefined,
      turnItemSource: undefined,
      onOpenThread: () => {},
      workflowOpening: null,
      onForkFromRun: undefined,
      onToggleTurnFold: () => {},
      onToggleAttemptFold: () => {},
      onFileOpen: () => {},
      onFileDownload: () => {},
      openPullRequest: () => {},
      onToggleWorkGroup: () => {},
      onToggleWorkEntry: () => {},
      onCancelWorktreeSetup: null,
      retryableWorkspacePreparationRunIds: new Set(),
      onRetryWorkspacePreparation: null,
      onWorktreeSetupWorkLocally: null,
      onOpenWorktreeSetupTerminal: null,
      workGroupViewState: {
        scrollPositions: new Map(),
        expandedEntries: new Set(),
      },
    };
    const threadLinkText = "[First. Second](t3-thread://v2/env-spoken/thread-other) Third.";
    const fencedCodeText = "```ts\nconst value = 1;\n```\nAfter code.";
    const tableText = "| Name | Value |\n| --- | --- |\n| Alpha | One |\n| Beta | Two |";

    await using screen = await render(
      <TimelineRowCtx value={timelineRowContext}>
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-1",
            createdAt: "2026-12-24T00:00:00.000Z",
            updatedAt: "2026-12-24T00:00:00.000Z",
            spokenMessage: {
              status: "completed",
              text: "**All done.**",
              heardCount: 1,
              totalSentences: 1,
              cutoffCharIndex: 13,
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-2",
            createdAt: "2026-12-24T00:00:01.000Z",
            updatedAt: "2026-12-24T00:00:01.000Z",
            spokenMessage: {
              status: "interrupted",
              text: "- **第一句。**\n- Third [title](t3-thread://v2/env-spoken/thread-other)",
              heardCount: 1,
              totalSentences: 3,
              cutoffCharIndex: 8,
              interruptReason: "barge_in",
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-3",
            createdAt: "2026-12-24T00:00:02.000Z",
            updatedAt: "2026-12-24T00:00:02.000Z",
            spokenMessage: {
              status: "interrupted",
              text: "1. Never heard",
              heardCount: 0,
              totalSentences: 1,
              cutoffCharIndex: 0,
              interruptReason: "barge_in",
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-4",
            createdAt: "2026-12-24T00:00:03.000Z",
            updatedAt: "2026-12-24T00:00:03.000Z",
            spokenMessage: {
              status: "interrupted",
              text: threadLinkText,
              heardCount: 1,
              totalSentences: 3,
              cutoffCharIndex: "[First.".length,
              interruptReason: "barge_in",
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-5",
            createdAt: "2026-12-24T00:00:04.000Z",
            updatedAt: "2026-12-24T00:00:04.000Z",
            spokenMessage: {
              status: "interrupted",
              text: fencedCodeText,
              heardCount: 3,
              totalSentences: 4,
              cutoffCharIndex: "```ts\nconst value = 1;\n```".length,
              interruptReason: "barge_in",
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-6",
            createdAt: "2026-12-24T00:00:05.000Z",
            updatedAt: "2026-12-24T00:00:05.000Z",
            spokenMessage: {
              status: "interrupted",
              text: tableText,
              heardCount: 3,
              totalSentences: 4,
              cutoffCharIndex: "| Name | Value |\n| --- | --- |\n| Alpha | One |".length,
              interruptReason: "barge_in",
            },
          }}
        />
        <SpokenMessageTimelineRow
          row={{
            kind: "spoken-message",
            id: "spoken-7",
            createdAt: "2026-12-24T00:00:06.000Z",
            updatedAt: "2026-12-24T00:00:06.000Z",
            spokenMessage: {
              status: "speaking",
              text: "Still speaking.",
              heardCount: 0,
              totalSentences: 1,
              cutoffCharIndex: 0,
            },
          }}
        />
      </TimelineRowCtx>,
    );

    await expect.element(screen.getByText("All done.")).toBeVisible();
    const [completed, interrupted, unheard, threadLink, fencedCode, table, speakingRow] =
      document.querySelectorAll('[data-testid="spoken-call-message"]');
    expect(completed?.querySelector('[data-thread-find-text="true"] strong')?.textContent).toBe(
      "All done.",
    );
    expect(completed?.textContent).not.toContain("[Stopped here]");
    expect(completed?.querySelector('[data-assistant-citation-source="spoken-1"]')).not.toBeNull();
    expect(completed?.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
    expect(completed?.querySelector('button[aria-label="Read aloud"]')).not.toBeNull();
    const copiedTexts: string[] = [];
    const writeTextSpy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (value) => {
        copiedTexts.push(value);
      });
    try {
      const interruptedCopyButton = interrupted?.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy message"]',
      );
      expect(interruptedCopyButton).not.toBeNull();
      interruptedCopyButton?.click();
      await vi.waitFor(() => {
        expect(copiedTexts).toHaveLength(1);
      });
      expect(copiedTexts[0]).toBe(
        "- **第一句。**\n- Third [title](t3-thread://v2/env-spoken/thread-other)",
      );
      expect(copiedTexts[0]).not.toContain("[Stopped here]");
    } finally {
      writeTextSpy.mockRestore();
    }
    expect(speakingRow?.textContent).toContain("Speaking");
    expect(speakingRow?.querySelector('button[aria-label="Copy message"]')).toBeNull();
    expect(interrupted?.querySelectorAll("li")).toHaveLength(2);
    expect(interrupted?.querySelector("strong")?.textContent).toBe("第一句。 [Stopped here]");
    expect(interrupted?.querySelectorAll("li")[1]?.textContent).toBe("Third title");
    expect(unheard?.querySelector("p")?.textContent).toBe("[Stopped here]");
    expect(unheard?.querySelector("ol > li")?.textContent).toBe("Never heard");
    expect(threadLink?.querySelector('[data-slot="context-chip-label"]')?.textContent).toBe(
      "First. Second",
    );
    expect(threadLink?.querySelector("p")?.textContent).toBe("First. Second [Stopped here] Third.");
    expect(fencedCode?.querySelector("pre code")?.textContent?.trim()).toBe("const value = 1;");
    expect(
      Array.from(
        fencedCode?.querySelectorAll('[data-assistant-citation-source="spoken-5"] p') ?? [],
        (p) => p.textContent,
      ),
    ).toEqual(["[Stopped here]", "After code."]);
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(table?.querySelectorAll("tbody tr")[0]?.querySelectorAll("td")[1]?.textContent).toBe(
      "One [Stopped here]",
    );
  });

  it("persists the 3-in-1 voice mode choice via chevron and right-click, and handles temporary fallbacks", async () => {
    const previousMode = window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY);
    window.localStorage.removeItem(COMPOSER_VOICE_MODE_STORAGE_KEY);
    using _restoreStorage = {
      [Symbol.dispose]() {
        if (previousMode === null) {
          window.localStorage.removeItem(COMPOSER_VOICE_MODE_STORAGE_KEY);
        } else {
          window.localStorage.setItem(COMPOSER_VOICE_MODE_STORAGE_KEY, previousMode);
        }
      },
    };

    const h = createControllerHarness({
      connectSpokenCall: () => ({
        setUserSpeaking: () => {},
        reportPlayback: () => {},
        dispose: () => {},
      }),
    });
    const onStartDictation = vi.fn();
    const onStopDictation = vi.fn();
    const environmentId = EnvironmentId.make("env-mode-1");
    const threadId = ThreadId.make("thread-mode-1");
    const ownerKey = `${environmentId}:${threadId}`;
    const modelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };

    const renderModeButton = (overrides?: {
      readonly dictationShown?: boolean;
      readonly dictationDownload?: { downloaded: number; total: number } | null;
      readonly dictationPhase?: "idle" | "recording";
      readonly acceptsAudio?: boolean;
      readonly fastSupport?:
        | "supported"
        | "side-chat"
        | "subagent"
        | "unsupported-server"
        | "no-fast-model"
        | "unavailable";
      readonly createBlockReason?: string;
      readonly liveVoiceAllowed?: boolean;
      readonly sendDisabledReason?: string;
      readonly blockClearsItself?: boolean;
    }) => (
      <ComposerVoiceModeButton
        dictation={{
          shown: overrides?.dictationShown ?? true,
          download: overrides?.dictationDownload ?? null,
          state: {
            phase: overrides?.dictationPhase ?? "idle",
            error: null,
            errorAction: null,
          },
          disabled: false,
          onStart: onStartDictation,
          onStop: onStopDictation,
          onCancel: () => {},
          onSkipPostProcessing: () => {},
        }}
        liveVoice={{
          allowed: overrides?.liveVoiceAllowed ?? true,
          acceptsAudio: overrides?.acceptsAudio ?? true,
          fastSupport: overrides?.fastSupport ?? "supported",
          environmentId,
          threadId,
          ownerKey,
          label: "Mode test",
          draftTarget: { environmentId, threadId },
          sendDisabledReason: overrides?.sendDisabledReason ?? null,
          blockClearsItself: overrides?.blockClearsItself ?? false,
          disabled: false,
          createBlockReason: overrides?.createBlockReason ?? null,
          modelSelection,
          runtimeMode: "full-access",
          draftSeed: {
            projectId: null,
            isLocalDraft: false,
            title: "Mode test",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-24T00:00:00.000Z",
          },
          openDraftRoute: () => {},
          controller: h.controller,
        }}
      />
    );

    await using screen = await render(renderModeButton());

    // Default starts on Voice input.
    const dictationButton = screen.getByRole("button", { name: "Start voice input" });
    await expect.element(dictationButton).toBeVisible();
    await dictationButton.click();
    expect(onStartDictation).toHaveBeenCalledOnce();

    // When dictation is hidden, the button falls back to Live voice and the menu checks the effective mode.
    await screen.rerender(renderModeButton({ dictationShown: false }));
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Live voice Hands-free talk, text/ }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("menuitemradio", { name: /Voice input/ }))
      .toHaveAttribute("aria-checked", "false");
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await screen.rerender(renderModeButton({ dictationShown: true }));

    // Switch to Live voice via the chevron menu and confirm persistence + primary click starts it.
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await page.getByRole("menuitemradio", { name: /^Live voice Hands-free talk, text/ }).click();
    expect(window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY)).toBe('"live-voice"');
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();

    // Idle speech model download does not hijack Live voice into a dictation spinner.
    await screen.rerender(renderModeButton({ dictationDownload: { downloaded: 50, total: 100 } }));
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();
    await screen.rerender(renderModeButton({ dictationDownload: null }));

    await screen.getByRole("button", { name: "Start live voice" }).click();
    await expect.element(screen.getByRole("button", { name: "End live voice" })).toBeVisible();

    // Pending question during an active call falls back to the mic so the user can dictate an answer.
    await screen.rerender(renderModeButton({ liveVoiceAllowed: false }));
    await expect.element(screen.getByRole("button", { name: "Start voice input" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Switch voice mode" }).query()).toBeNull();
    await screen.rerender(renderModeButton({ liveVoiceAllowed: true }));
    await expect.element(screen.getByRole("button", { name: "End live voice" })).toBeVisible();

    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await page.getByRole("menuitemradio", { name: /^Live voice fast/ }).click();
    expect(window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY)).toBe('"live-voice-fast"');
    await expect
      .element(screen.getByRole("button", { name: "Start live voice fast" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Start live voice fast" }).click();
    await expect.element(screen.getByRole("button", { name: "End live voice fast" })).toBeVisible();
    expect(h.controller.getSnapshot().fastAgent).toBe(true);
    await screen.getByRole("button", { name: "End live voice fast" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Start live voice fast" }))
      .toBeVisible();

    await screen.rerender(renderModeButton({ fastSupport: "side-chat" }));
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();
    expect(window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY)).toBe('"live-voice-fast"');
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Live voice fast/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByText("Unavailable in side chats")).toBeVisible();
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await screen.rerender(renderModeButton({ fastSupport: "supported" }));
    await expect
      .element(screen.getByRole("button", { name: "Start live voice fast" }))
      .toBeVisible();

    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await page.getByRole("menuitemradio", { name: /Voice call/ }).click();
    await expect.element(screen.getByRole("button", { name: "Start voice call" })).toBeVisible();
    await screen.getByRole("button", { name: "Start voice call" }).click();
    await expect.element(screen.getByRole("button", { name: "End voice call" })).toBeVisible();
    await screen.getByRole("button", { name: "End voice call" }).click();
    await expect.element(screen.getByRole("button", { name: "Start voice call" })).toBeVisible();

    // Switch back to Live voice to verify dictation override and temporary fallbacks.
    await screen.getByRole("button", { name: "Switch voice mode" }).click();
    await page.getByRole("menuitemradio", { name: /^Live voice Hands-free talk, text/ }).click();
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();

    // Active shortcut-triggered dictation overrides the button to Stop, then restores Live voice.
    await screen.rerender(renderModeButton({ dictationPhase: "recording" }));
    await expect.element(screen.getByRole("button", { name: "Stop voice input" })).toBeVisible();
    await screen.getByRole("button", { name: "Stop voice input" }).click();
    expect(onStopDictation).toHaveBeenCalledOnce();
    await screen.rerender(renderModeButton({ dictationPhase: "idle" }));
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();

    // Non-audio model temporarily falls back to Voice input without overwriting saved preference.
    await screen.rerender(renderModeButton({ acceptsAudio: false }));
    await expect.element(screen.getByRole("button", { name: "Start voice input" })).toBeVisible();
    expect(window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY)).toBe('"live-voice"');

    // A draft voice cannot create also falls back temporarily, then restores when ready.
    await screen.rerender(
      renderModeButton({ acceptsAudio: true, createBlockReason: "Send a first message" }),
    );
    await expect.element(screen.getByRole("button", { name: "Start voice input" })).toBeVisible();
    await screen.rerender(renderModeButton({ acceptsAudio: true }));
    await expect.element(screen.getByRole("button", { name: "Start live voice" })).toBeVisible();

    // A block that lasts until the user acts leaves a working mic.
    await screen.rerender(renderModeButton({ sendDisabledReason: "Workspace folder missing" }));
    await expect.element(screen.getByRole("button", { name: "Start voice input" })).toBeVisible();

    // A block that clears itself disables Live voice in place and says why on hover.
    await screen.rerender(
      renderModeButton({ sendDisabledReason: "Messages loading", blockClearsItself: true }),
    );
    const blockedLiveVoice = screen.getByRole("button", { name: "Start live voice" });
    await expect.element(blockedLiveVoice).toHaveAttribute("aria-disabled", "true");
    await blockedLiveVoice.hover();
    await expect.element(page.getByText("Messages loading")).toBeVisible();
    await screen.rerender(renderModeButton());

    // Desktop right-click opens the same mode picker and switches to Voice call.
    const liveVoiceButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Start live voice"]',
    );
    expect(liveVoiceButton).not.toBeNull();
    liveVoiceButton!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
    await page.getByRole("menuitemradio", { name: /Voice call/ }).click();
    expect(window.localStorage.getItem(COMPOSER_VOICE_MODE_STORAGE_KEY)).toBe('"voice-call"');
    await expect.element(screen.getByRole("button", { name: "Start voice call" })).toBeVisible();
  });

  it("keeps Read Aloud Off fallback and voice picker strictly on local on-device browser voices", async () => {
    const remoteVoice = {
      voiceURI: "google-remote-en",
      name: "Google US English",
      lang: "en-US",
      localService: false,
      default: true,
    } as SpeechSynthesisVoice;
    const localVoice = {
      voiceURI: "local-samantha",
      name: "Samantha",
      lang: "en-US",
      localService: true,
      default: false,
    } as SpeechSynthesisVoice;
    const localFrenchVoice = {
      voiceURI: "local-amelie",
      name: "Amelie",
      lang: "fr-CA",
      localService: true,
      default: false,
    } as SpeechSynthesisVoice;

    let voices: SpeechSynthesisVoice[] = [remoteVoice, localVoice, localFrenchVoice];
    const spokenUtterances: SpeechSynthesisUtterance[] = [];
    const target = new EventTarget();
    const fakeSpeechSynthesis = {
      getVoices: () => voices,
      speak: (utterance: SpeechSynthesisUtterance) => {
        spokenUtterances.push(utterance);
        queueMicrotask(() => utterance.onend?.(new Event("end") as SpeechSynthesisEvent));
      },
      resume: () => {},
      pause: () => {},
      cancel: () => {},
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    } as unknown as SpeechSynthesis;

    const originalDescriptor = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
    const originalUtteranceDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "SpeechSynthesisUtterance",
    );
    class FakeSpeechSynthesisUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: SpeechSynthesisVoice | null = null;
      onend: ((event: SpeechSynthesisEvent) => void) | null = null;
      onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null;
      onboundary: ((event: SpeechSynthesisEvent) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: fakeSpeechSynthesis,
    });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: FakeSpeechSynthesisUtterance,
    });

    const environmentId = EnvironmentId.make("env-local-voice-1");
    const h = createControllerHarness();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "off",
        environmentId: null,
        voice: remoteVoice.voiceURI,
      },
    });

    try {
      await using screen = await render(
        <SpokenCallSettingsPopover
          environmentId={environmentId}
          controller={h.controller}
          triggerSize="icon-xs"
          side="bottom"
        />,
      );

      await screen.getByRole("button", { name: "Voice call audio settings" }).click();
      const voiceTrigger = page.getByRole("combobox", { name: "Voice call voice" });
      await expect.element(voiceTrigger).toBeVisible();
      await expect.element(voiceTrigger).toHaveTextContent("VoiceDefault");
      await voiceTrigger.click();

      await expect.element(page.getByRole("option", { name: "Samantha" })).toBeVisible();
      await expect.element(page.getByRole("option", { name: "Amelie" })).toBeVisible();
      expect(page.getByRole("option", { name: "Google US English" }).query()).toBeNull();

      await page.getByRole("option", { name: "Samantha" }).click();
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud.inheritedOverrides?.system?.voice).toBe(
          "local-samantha",
        );
      });
      expect(getClientSettings().readAloud.provider).toBe("off");

      const voiceTriggerEl = voiceTrigger.element() as HTMLElement;
      voiceTriggerEl.focus();
      await userEvent.keyboard("a");
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud.inheritedOverrides?.system?.voice).toBe(
          "local-amelie",
        );
      });
      await voiceTrigger.click();
      await page.getByRole("option", { name: "Samantha" }).click();
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud.inheritedOverrides?.system?.voice).toBe(
          "local-samantha",
        );
      });

      // Default Read Aloud Off fallback must explicitly bind a local voice instead of leaving utterance.voice null.
      const fallbackSettings = resolveSpokenCallSpeechSettings({
        settings: DEFAULT_READ_ALOUD_SETTINGS,
        boundEnvironmentId: environmentId,
      });
      const localPlayback = await prepareSpokenCallPcmPlayback({
        text: "Hello on device.",
        settings: fallbackSettings,
        signal: new AbortController().signal,
        getPcmOutput: () => null,
        attachAudio: () => null,
      });
      await localPlayback.play();
      await localPlayback.finished;
      expect(spokenUtterances).toHaveLength(1);
      expect(spokenUtterances[0]?.voice?.voiceURI).toBe("local-samantha");
      expect(spokenUtterances[0]?.voice?.localService).toBe(true);

      // Asynchronous browser voice loading waits for voiceschanged and still selects a local voice.
      voices = [];
      const asyncPlaybackPromise = prepareSpokenCallPcmPlayback({
        text: "Loaded asynchronously.",
        settings: fallbackSettings,
        signal: new AbortController().signal,
        getPcmOutput: () => null,
        attachAudio: () => null,
      });
      queueMicrotask(() => {
        voices = [remoteVoice, localVoice];
        target.dispatchEvent(new Event("voiceschanged"));
      });
      const asyncPlayback = await asyncPlaybackPromise;
      await asyncPlayback.play();
      await asyncPlayback.finished;
      expect(spokenUtterances).toHaveLength(2);
      expect(spokenUtterances[1]?.voice?.voiceURI).toBe("local-samantha");

      // When only network-backed voices exist, Read Aloud Off refuses to speak rather than sending text remotely.
      voices = [remoteVoice];
      await expect(
        prepareSpokenCallPcmPlayback({
          text: "Do not send remotely.",
          settings: fallbackSettings,
          signal: new AbortController().signal,
          getPcmOutput: () => null,
          attachAudio: () => null,
        }),
      ).rejects.toThrow("No on-device system voice is available in this browser.");
      expect(spokenUtterances).toHaveLength(2);

      // Explicit system provider keeps network voices visible in the picker and honors the saved voice.
      voices = [remoteVoice];
      target.dispatchEvent(new Event("voiceschanged"));
      await updateClientSettings({
        readAloud: {
          ...DEFAULT_READ_ALOUD_SETTINGS,
          provider: "system",
          environmentId: null,
          voice: remoteVoice.voiceURI,
        },
      });
      await expect.element(voiceTrigger).toBeVisible();
      await expect.element(voiceTrigger).toHaveTextContent("VoiceGoogle US English");
      await voiceTrigger.click();
      await expect.element(page.getByRole("option", { name: "Google US English" })).toBeVisible();
      await page.getByRole("option", { name: "Default" }).click();
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud.voice).toBe("");
      });

      const explicitSystemSettings = resolveSpokenCallSpeechSettings({
        settings: {
          ...DEFAULT_READ_ALOUD_SETTINGS,
          provider: "system",
          voice: remoteVoice.voiceURI,
        },
        boundEnvironmentId: environmentId,
      });
      const explicitPlayback = await prepareSpokenCallPcmPlayback({
        text: "Explicit system voice.",
        settings: explicitSystemSettings,
        signal: new AbortController().signal,
        getPcmOutput: () => null,
        attachAudio: () => null,
      });
      await explicitPlayback.play();
      await explicitPlayback.finished;
      expect(spokenUtterances).toHaveLength(3);
      expect(spokenUtterances[2]?.voice?.voiceURI).toBe("google-remote-en");
    } finally {
      __resetClientSettingsPersistenceForTests();
      if (originalDescriptor) {
        Object.defineProperty(window, "speechSynthesis", originalDescriptor);
      } else {
        Reflect.deleteProperty(window, "speechSynthesis");
      }
      if (originalUtteranceDescriptor) {
        Object.defineProperty(window, "SpeechSynthesisUtterance", originalUtteranceDescriptor);
      } else {
        Reflect.deleteProperty(window, "SpeechSynthesisUtterance");
      }
    }
  });

  it("adopts server defaultSpeechSynthesis in SpokenCallSettingsPopover when readAloud is untouched", async () => {
    const h = createControllerHarness();
    const environmentId = EnvironmentId.make("env-server-default-tts");
    const target = new PrimaryConnectionTarget({
      environmentId,
      label: "Primary",
      httpBaseUrl: window.location.origin,
      wsBaseUrl: "ws://localhost",
    });
    const prepared: PreparedConnection = {
      ...target,
      target,
      httpAuthorization: null,
      socketUrl: "ws://localhost/ws",
    };
    const settingsAtom = Atom.make<ServerSettings | null>({
      ...DEFAULT_SERVER_SETTINGS,
      defaultSpeechSynthesis: {
        provider: "openai-realtime",
        model: "gpt-realtime-2.1-mini",
      },
    });
    const settingsSpy = vi
      .spyOn(serverEnvironment, "settingsValueAtom")
      .mockReturnValue(settingsAtom);
    const preparedSpy = vi
      .spyOn(environmentSession, "preparedConnectionValueAtom")
      .mockReturnValue(Atom.make(Option.some(prepared)));
    const scopeSpy = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
      Atom.make(
        AsyncResult.success({
          authenticated: true,
          scopes: [AuthOrchestrationOperateScope],
        } as unknown as AuthSessionState),
      ),
    );
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (pathname === "/api/voice/synthesis/openai-realtime/models") {
        return Promise.resolve(
          Response.json({
            ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
            defaultModel: "gpt-realtime-2.1-mini",
            apiKeyProvider: "openai",
            hostAuthAvailable: false,
            supportsModelSelection: true,
            supportsVoiceSelection: true,
            speedAppliedByProvider: true,
            models: [
              {
                id: "gpt-realtime-2.1-mini",
                name: "GPT Realtime 2.1 Mini",
                voices: ["marin", "coral"],
                voiceNames: { marin: "Marin", coral: "Coral" },
              },
            ],
          }),
        );
      }
      return realFetch(input, init);
    });

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      readAloud: DEFAULT_READ_ALOUD_SETTINGS,
    });

    try {
      await using screen = await render(
        <SpokenCallSettingsPopover
          environmentId={environmentId}
          controller={h.controller}
          triggerSize="icon-xs"
          side="bottom"
        />,
      );

      await screen.getByRole("button", { name: "Voice call audio settings" }).click();
      const engineTrigger = page.getByRole("combobox", { name: "Voice call speech engine" });
      await expect.element(engineTrigger).toHaveTextContent("EngineOpenAI Realtime Mini");

      const voiceTrigger = page.getByRole("combobox", { name: "Voice call voice" });
      await expect.element(voiceTrigger).toHaveTextContent("VoiceDefault");
      await voiceTrigger.click();
      await page.getByRole("option", { name: "Coral" }).click();
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud).toMatchObject({
          provider: "off",
          environmentId: null,
          model: "",
          voice: "",
          inheritedOverrides: { "openai-realtime": { voice: "coral" } },
        });
      });
      await engineTrigger.click();
      await page.getByRole("option", { name: "OpenAI Realtime", exact: true }).click();
      await vi.waitFor(() => {
        expect(getClientSettings().readAloud).toMatchObject({
          provider: "off",
          environmentId: null,
          model: "",
          voice: "",
          inheritedOverrides: {
            "openai-realtime": { model: "gpt-realtime-2.1", voice: "coral" },
          },
        });
      });
      await expect.element(engineTrigger).toHaveTextContent("EngineOpenAI Realtime");
      // Picking a voice or OpenAI model on one server keeps another server on its own default (no cross-environment routing).
      const otherEnv = EnvironmentId.make("env-other-device-only");
      expect(
        resolveSpokenCallSpeechSettings({
          settings: getClientSettings().readAloud,
          boundEnvironmentId: otherEnv,
          serverDefault: { provider: "system" },
        }),
      ).toMatchObject({
        provider: "system",
        environmentId: null,
        voice: "",
        localSystemVoiceOnly: true,
      });
    } finally {
      fetchSpy.mockRestore();
      settingsSpy.mockRestore();
      preparedSpy.mockRestore();
      scopeSpy.mockRestore();
      __resetClientSettingsPersistenceForTests();
    }
  });
});
