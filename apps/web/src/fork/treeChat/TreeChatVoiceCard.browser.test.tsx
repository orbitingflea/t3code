import {
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentProject, presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  TreeChatError,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type { ServerModelDictationContext } from "@t3tools/contracts/fork/voiceTranscription";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { decodeServerModelDictationRequest } from "@t3tools/shared/fork/voiceTranscription";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { GlobalVoiceInputIndicator } from "../../components/chat/GlobalVoiceInputIndicator";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { useRightPanelStore } from "../../rightPanelStore";
import { chooseAudioDestination, useRawAudioChoice } from "../../speech/voiceConsent";
import { attachmentEnvironment } from "../../state/attachments";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { TreeChatCard } from "./TreeChatCard";
import {
  submitTreeChatUserNode,
  TreeChatComposerFields,
  type TreeChatVoiceTarget,
  useTreeChatNodeSubmit,
} from "./TreeChatVoiceComposerControl";
import { postTreeChatUserNodeCommand } from "./treeChatState";
import {
  clearTreeChatComposerQuote,
  openTreeChatComposer,
  patchTreeChatViewState,
  readTreeChatViewState,
  resetTreeChatViewStore,
  treeChatPendingSubmissions,
  type TreeChatCapturedSubmission,
  updateTreeChatViewDraft,
  useTreeChatComposerMap,
  useTreeChatNodeDraft,
  useTreeChatRootComposerOpen,
  useTreeChatRootDraft,
} from "./treeChatViewStore";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-tree-voice"),
  threadId: ThreadId.make("thread-tree-voice"),
};

function makeVoiceNode(voice?: NonNullable<TreeChatNode["voice"]>, text = ""): TreeChatNode {
  return {
    id: TreeNodeId.make("tc-voice-1"),
    threadId: threadRef.threadId,
    parents: [],
    role: "user",
    text,
    quote: null,
    sourceRunId: null,
    editedFromId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    seq: 1,
    reactions: [],
    doneOverride: null,
    ...(voice === undefined ? {} : { voice }),
  };
}

const noop = () => undefined;
const noopAsync = async () => true;

it("renders pending, completed replay toggle, and failed retry controls on Tree voice cards", async () => {
  const baseVoice = {
    attachmentId: ChatAttachmentId.make(
      "thread-tree-voice-00000000-0000-4000-8000-000000000001-wav",
    ),
    fileName: "Voice-tree.wav",
    mimeType: "audio/wav",
    sizeBytes: 32_044,
    updatedAt: "2026-12-20T00:00:00.000Z",
  } as const;

  const renderCard = (node: TreeChatNode) => (
    <TreeChatCard
      node={node}
      threadRef={threadRef}
      x={0}
      y={0}
      width={380}
      focused
      compacted={false}
      unseen={false}
      doneState={{ done: false, autoDone: false, manualOverride: null }}
      resolved={false}
      dimResolved={false}
      composer={null}
      onFocus={noop}
      onOpenComposer={noop}
      onClearQuote={noop}
      onCloseComposer={noop}
      onSubmitReply={noopAsync}
      onSubmitEdit={noopAsync}
      onToggleReaction={noop}
      onToggleDone={noop}
      onHeightChange={noop}
    />
  );

  await using screen = await render(renderCard(makeVoiceNode({ ...baseVoice, status: "pending" })));

  await expect.element(page.getByText("Transcribing…")).toBeVisible();
  expect(document.querySelector("[data-voice-transcript-player]")).not.toBeNull();
  expect(document.querySelector('[data-slot="tree-chat-edit-trigger"]')).toBeNull();

  await screen.rerender(
    renderCard(
      makeVoiceNode({
        ...baseVoice,
        status: "completed",
        transcript: "Tree branch voice transcript ready",
        updatedAt: "2026-12-20T00:00:05.000Z",
      }),
    ),
  );

  await expect.element(page.getByText("Tree branch voice transcript ready")).toBeVisible();
  expect(document.querySelector("[data-voice-transcript-player]")).toBeNull();
  const playToggle = page.getByRole("button", { name: "Play original voice audio" });
  await expect.element(playToggle).toBeVisible();
  await playToggle.click();
  expect(document.querySelector("[data-voice-transcript-player]")).not.toBeNull();

  await screen.rerender(
    renderCard(
      makeVoiceNode({
        ...baseVoice,
        status: "failed",
        error: "Network timeout",
        updatedAt: "2026-12-20T00:00:06.000Z",
      }),
    ),
  );

  await expect.element(page.getByText("Transcription failed")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});

function VoiceComposerHarness(props: {
  readonly draft: string;
  readonly submitting?: boolean;
  readonly withVoice?: boolean;
  readonly visible?: boolean;
  readonly threadRef?: ScopedThreadRef;
  readonly target?: TreeChatVoiceTarget;
  readonly onDraftChange?: (text: string) => void;
  readonly onClose: () => void;
  readonly onSubmitText: () => Promise<boolean>;
  readonly onSubmitVoice: (
    voice: TreeChatVoiceAttachment,
    submission: TreeChatCapturedSubmission,
  ) => Promise<boolean>;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  return (
    <TreeChatComposerFields
      textareaRef={textareaRef}
      draft={props.draft}
      rows={2}
      placeholder="Reply..."
      inputSlot="tree-chat-composer-input"
      submitSlot="tree-chat-composer-submit"
      submitLabel="Send"
      textareaClassName="min-h-[2lh]"
      submitting={props.submitting ?? false}
      voice={
        props.withVoice === false
          ? undefined
          : {
              threadRef: props.threadRef ?? threadRef,
              target: props.target ?? { kind: "reply", nodeId: TreeNodeId.make("tc-parent") },
              visible: props.visible ?? true,
              onSubmitVoice: props.onSubmitVoice,
            }
      }
      onDraftChange={props.onDraftChange ?? noop}
      onClose={props.onClose}
      onSubmitText={props.onSubmitText}
    />
  );
}

function setupTreeVoiceTestEnvironment(attachmentPrefix: string): Disposable {
  const stack = new DisposableStack();
  const providerInstanceId = ProviderInstanceId.make("provider-audio");
  const modelSlug = "audio-model";
  const now = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
  const previousRawAudio = window.localStorage.getItem("t3code:voice-raw-audio:v1");
  window.localStorage.setItem("t3code:voice-raw-audio:v1", "true");
  resetTreeChatViewStore();
  useRightPanelStore.getState().removeThread(threadRef);

  stack.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        state: AudioContextState = "running";
        destination = {};
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  stack.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port: {
          onmessage?: (event: { data: Float32Array<ArrayBuffer> | "stopped" }) => void;
          postMessage: (message: string) => void;
          close: () => void;
        } = {
          postMessage: (message: string) => {
            if (message !== "stop") return;
            this.port.onmessage?.({ data: new Float32Array(1_600).fill(0.1) });
            this.port.onmessage?.({ data: "stopped" });
          },
          close: () => {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );

  stack.defer(() => {
    resetTreeChatViewStore();
    useRightPanelStore.getState().removeThread(threadRef);
    if (previousRawAudio === null) {
      window.localStorage.removeItem("t3code:voice-raw-audio:v1");
    } else {
      window.localStorage.setItem("t3code:voice-raw-audio:v1", previousRawAudio);
    }
  });

  const audioProvider: ServerProvider = {
    instanceId: providerInstanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Audio Provider",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-20T00:00:00.000Z",
    models: [
      {
        slug: modelSlug,
        name: "Audio Model",
        isCustom: false,
        supportsAudioInput: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
  const providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>([audioProvider]);
  stack.use(vi.spyOn(serverEnvironment, "providersValueAtom").mockReturnValue(providersAtom));

  const threadSource: OrchestrationV2ThreadShell = {
    createdBy: "user",
    creationSource: "web",
    id: threadRef.threadId,
    projectId: ProjectId.make("project-tree-voice"),
    title: "Tree voice thread",
    providerInstanceId,
    modelSelection: {
      instanceId: providerInstanceId,
      model: modelSlug,
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadRef.threadId,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    latestRunQuiet: false,
    activeRunId: null,
    activityRunStartedAt: null,
    activityRunStatus: null,
    blockedOnThreadWait: false,
    status: "idle",
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    pendingRuntimeRequest: null,
    pendingGuestMessageCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    lastVisitedAt: null,
    opens: null,
    titleRegeneration: null,
    lastTitleRegeneration: null,
    deletedAt: null,
  };
  const threadShellAtom = Atom.make(presentThreadShell(threadRef.environmentId, threadSource));
  const missingThreadShellAtom = Atom.make(null);
  stack.use(
    vi
      .spyOn(environmentThreadShells, "quietThreadShellAtom")
      .mockImplementation((ref) =>
        ref.environmentId === threadRef.environmentId && ref.threadId === threadRef.threadId
          ? threadShellAtom
          : missingThreadShellAtom,
      ),
  );
  stack.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(async () => {
      const track = Object.assign(new EventTarget(), {
        stop: noop,
        muted: false,
        readyState: "live",
      });
      return { getTracks: () => [track] } as unknown as MediaStream;
    }),
  );

  const sessionAtom = Atom.make(
    AsyncResult.success<AuthSessionState>({
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      sessionId: AuthSessionId.make("session-tree-voice"),
      sessionMethod: "browser-session-cookie",
      scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
      expiresAt: DateTime.makeUnsafe("2026-12-21T00:00:00.000Z"),
    }),
  );
  stack.use(vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom));

  const prepared: PreparedConnection = {
    environmentId: threadRef.environmentId,
    label: "Tree voice env",
    httpBaseUrl: "http://127.0.0.1:41234",
    socketUrl: "ws://127.0.0.1:41234/ws",
    httpAuthorization: null,
    target: new PrimaryConnectionTarget({
      environmentId: threadRef.environmentId,
      label: "Tree voice env",
      httpBaseUrl: "http://127.0.0.1:41234",
      wsBaseUrl: "ws://127.0.0.1:41234",
    }),
  };
  const preparedAtom = Atom.make(Option.some(prepared));
  const emptyPreparedAtom = Atom.make(Option.none<PreparedConnection>());
  stack.use(
    vi
      .spyOn(environmentSession, "preparedConnectionValueAtom")
      .mockImplementation((envId) =>
        envId === threadRef.environmentId ? preparedAtom : emptyPreparedAtom,
      ),
  );

  let uploadSeq = 0;
  stack.use(
    vi.spyOn(attachmentEnvironment.createUploadUrl, "run").mockImplementation(() =>
      Effect.sync(() => {
        const attachmentId = `${attachmentPrefix}-${++uploadSeq}`;
        return {
          attachmentId,
          relativeUrl: `/api/attachments/upload/${attachmentId}`,
          expiresAt: 0,
        };
      }),
    ),
  );
  stack.use(vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200));
  stack.use(
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    }),
  );

  return stack;
}

it("sends raw-audio Tree Chat recordings from Send/Enter and replaces Stop with Discard", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-voice");

  const onClose = vi.fn();
  const onSubmitText = vi.fn(async () => true);
  const onSubmitVoice = vi.fn(async (_voice: TreeChatVoiceAttachment) => true);

  await using screen = await render(
    <VoiceComposerHarness
      draft=""
      onClose={onClose}
      onSubmitText={onSubmitText}
      onSubmitVoice={onSubmitVoice}
    />,
  );

  const recordButton = screen.getByRole("button", { name: "Record audio" });
  const sendButton = screen.getByRole("button", { name: "Send" });
  const input = screen.getByPlaceholder("Reply...");
  await expect.element(recordButton).toBeVisible();
  await expect.element(sendButton).toBeDisabled();

  await recordButton.click();
  const discardButton = screen.getByRole("button", { name: "Discard recording" });
  await expect.element(discardButton).toBeVisible();
  expect(screen.getByRole("button", { name: "Stop voice input" }).query()).toBeNull();
  await expect.element(sendButton).toBeEnabled();

  await discardButton.click();
  await expect.element(recordButton).toBeVisible();
  await expect.element(sendButton).toBeDisabled();
  expect(onClose).not.toHaveBeenCalled();

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await input.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recordButton).toBeVisible();
  expect(onClose).toHaveBeenCalledTimes(1);

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(recordButton).toBeVisible();
  expect(onClose).toHaveBeenCalledTimes(2);

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await sendButton.click();
  await expect.element(recordButton).toBeVisible();
  expect(onSubmitVoice).toHaveBeenCalledTimes(1);
  expect(onSubmitVoice.mock.calls[0]?.[0]).toMatchObject({
    mimeType: "audio/wav",
  });
  expect(onSubmitVoice.mock.calls[0]?.[0]?.attachmentId).toMatch(/^uploaded-tree-voice-\d+$/);
  expect(onSubmitVoice.mock.calls[0]?.[0]?.sizeBytes).toBeGreaterThan(44);
  expect(onSubmitText).not.toHaveBeenCalled();

  await screen.rerender(
    <VoiceComposerHarness
      draft="note with voice"
      onClose={onClose}
      onSubmitText={onSubmitText}
      onSubmitVoice={onSubmitVoice}
    />,
  );
  await input.click();
  await userEvent.keyboard("{Tab}{Enter}");
  await expect.element(discardButton).toBeVisible();
  await expect.element(input).toHaveFocus();
  const repeatEnter = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  input.element().dispatchEvent(repeatEnter);
  expect(repeatEnter.defaultPrevented).toBe(true);
  await expect.element(discardButton).toBeVisible();
  expect(onSubmitVoice).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Enter}");
  await expect.element(recordButton).toBeVisible();
  expect(onSubmitVoice).toHaveBeenCalledTimes(2);
  expect(onSubmitVoice.mock.calls[1]?.[0]).toMatchObject({
    mimeType: "audio/wav",
  });
  expect(onSubmitVoice.mock.calls[1]?.[0]?.attachmentId).toMatch(/^uploaded-tree-voice-\d+$/);
  expect(onSubmitVoice.mock.calls[1]?.[0]?.attachmentId).not.toBe(
    onSubmitVoice.mock.calls[0]?.[0]?.attachmentId,
  );
  expect(onSubmitVoice.mock.calls[1]?.[0]?.sizeBytes).toBeGreaterThan(44);
  expect(onSubmitText).not.toHaveBeenCalled();
});

it("keeps Tree Chat recordings alive across unmounts and tab switches, and posts from the global indicator", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-cross");

  const postedInputs: TreeChatPostUserNodeInput[] = [];
  let pendingPostGate: PromiseWithResolvers<void> | null = null;
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_registry, payload) => {
      postedInputs.push(payload.input);
      const gate = pendingPostGate;
      const node: TreeChatNode = {
        ...makeVoiceNode(
          {
            attachmentId: ChatAttachmentId.make(`tc-voice-${postedInputs.length}`),
            fileName: "Voice.wav",
            mimeType: "audio/wav",
            sizeBytes: 128,
            status: "pending",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          payload.input.text,
        ),
        id: TreeNodeId.make(`tc-posted-${postedInputs.length}`),
        parents: payload.input.parentIds,
        quote: payload.input.quote ?? null,
        seq: postedInputs.length,
      };
      return gate
        ? Effect.promise(() => gate.promise.then(() => ({ node, latestSeq: postedInputs.length })))
        : Effect.succeed({ node, latestSeq: postedInputs.length });
    });

  const scopeKey = scopedThreadKey(threadRef);
  const parentNodeId = TreeNodeId.make("tc-parent-cross");
  openTreeChatComposer(scopeKey, parentNodeId, { kind: "reply", quote: "quoted line" });
  updateTreeChatViewDraft(scopeKey, parentNodeId, "off-thread reply note");
  const onSubmitVoice = vi.fn(async () => true);
  const renderComposer = (
    target: TreeChatVoiceTarget,
    draft: string,
    visible = true,
    hiddenThread = false,
  ) => (
    <>
      <GlobalVoiceInputIndicator />
      <HiddenThreadContext value={hiddenThread}>
        <VoiceComposerHarness
          draft={draft}
          target={target}
          visible={visible}
          onClose={noop}
          onSubmitText={noopAsync}
          onSubmitVoice={onSubmitVoice}
        />
      </HiddenThreadContext>
    </>
  );

  await using screen = await render(
    renderComposer({ kind: "reply", nodeId: parentNodeId }, "off-thread reply note"),
  );
  await screen.getByRole("button", { name: "Record audio" }).click();
  await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();

  // Unmount composer: indicator appears, clicking it reopens Tree Chat, remount + Send succeeds.
  await screen.rerender(<GlobalVoiceInputIndicator />);
  await page.getByRole("button", { name: "Tree voice thread" }).click();
  expect(useRightPanelStore.getState().byThreadKey[scopeKey]).toMatchObject({
    isOpen: true,
    activeSurfaceId: "tree-chat",
  });
  await screen.rerender(
    renderComposer({ kind: "reply", nodeId: parentNodeId }, "off-thread reply note"),
  );
  await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByRole("button", { name: "Record audio" })).toBeVisible();
  expect(onSubmitVoice).toHaveBeenCalledTimes(1);

  // Off-screen stop posts inline reply with text + quote and clears stored composer/draft.
  await screen.getByRole("button", { name: "Record audio" }).click();
  await screen.rerender(<GlobalVoiceInputIndicator />);
  await page.getByRole("button", { name: "Stop voice input" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(1));
  expect(postedInputs[0]).toMatchObject({
    threadId: threadRef.threadId,
    parentIds: [parentNodeId],
    text: "off-thread reply note",
    quote: "quoted line",
    voice: { mimeType: "audio/wav" },
  });
  expect(readTreeChatViewState(scopeKey).composerByNodeId[parentNodeId]).toBeUndefined();
  expect(readTreeChatViewState(scopeKey).draftByNodeId[parentNodeId]).toBeUndefined();
  expect(page.getByText("This draft is no longer available.").query()).toBeNull();

  // Root composer: hiding panel, opening a modal over the thread, or closing composer reveals indicator.
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "off-thread root note" });
  await screen.rerender(renderComposer({ kind: "root" }, "off-thread root note", true));
  await screen.getByRole("button", { name: "Record audio" }).click();
  await screen.rerender(renderComposer({ kind: "root" }, "off-thread root note", true, true));
  await expect.element(page.getByRole("button", { name: "Stop voice input" })).toBeVisible();
  await screen.rerender(renderComposer({ kind: "root" }, "off-thread root note", true, false));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Stop voice input" }).query()).toBeNull(),
  );
  await screen.rerender(renderComposer({ kind: "root" }, "off-thread root note", false));
  await expect.element(page.getByRole("button", { name: "Stop voice input" })).toBeVisible();

  patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
  await screen.rerender(<GlobalVoiceInputIndicator />);
  await page.getByRole("button", { name: "Tree voice thread" }).click();
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(true);

  await page.getByRole("button", { name: "Stop voice input" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
  expect(postedInputs[1]).toMatchObject({
    threadId: threadRef.threadId,
    parentIds: [],
    text: "off-thread root note",
    voice: { mimeType: "audio/wav" },
  });
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(false);
  expect(readTreeChatViewState(scopeKey).rootDraft).toBe("");

  const indicator = page.getByRole("button", { name: "Tree voice thread" });
  const stopIndicator = page.getByRole("button", { name: "Stop voice input" });
  for (const kind of ["reply", "root"] as const) {
    const target: TreeChatVoiceTarget =
      kind === "reply" ? { kind: "reply", nodeId: parentNodeId } : { kind: "root" };
    if (kind === "reply")
      openTreeChatComposer(scopeKey, parentNodeId, { kind: "reply", quote: null }, "first");
    else patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "first" });
    await screen.rerender(renderComposer(target, "first"));
    await screen.getByRole("button", { name: "Record audio" }).click();
    await screen.rerender(<GlobalVoiceInputIndicator />);
    pendingPostGate = Promise.withResolvers<void>();
    await stopIndicator.click();
    await vi.waitFor(() => expect(postedInputs).toHaveLength(kind === "reply" ? 3 : 4));
    if (kind === "reply")
      openTreeChatComposer(scopeKey, parentNodeId, { kind: "edit" }, "newer edit");
    else patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "newer root" });
    pendingPostGate.resolve();
    await vi.waitFor(() => expect(indicator.query()).toBeNull());
  }
  expect(readTreeChatViewState(scopeKey)).toMatchObject({
    composerByNodeId: { [parentNodeId]: { kind: "edit" } },
    draftByNodeId: { [parentNodeId]: "newer edit" },
    rootComposerOpen: true,
    rootDraft: "newer root",
  });
});

it("retains failed Tree Chat voice recordings for retry, freezes in-flight sends, and rotates clientRequestId on edited retries", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-retry");
  const scopeKey = scopedThreadKey(threadRef);
  const parentId = TreeNodeId.make("tc-parent-retry");
  const postedInputs: TreeChatPostUserNodeInput[] = [];
  let shouldFail = false;
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_r, { input }) => {
      postedInputs.push(input);
      return shouldFail
        ? Effect.fail(new TreeChatError({ code: "internal", message: "server stopped" }))
        : Effect.succeed({
            node: makeVoiceNode(undefined, input.text),
            latestSeq: postedInputs.length,
          });
    });
  let holdNextUpload = true;
  let releaseUpload: (() => void) | null = null;
  using _xhrSend = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    if (holdNextUpload) {
      holdNextUpload = false;
      releaseUpload = () => this.dispatchEvent(new ProgressEvent("load"));
    } else {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    }
  });

  const target = { kind: "reply", nodeId: parentId } as const;
  const onCleared = vi.fn();
  function ReplySubmitHarness() {
    const draft = useTreeChatNodeDraft(scopeKey, parentId);
    const submit = useTreeChatNodeSubmit({
      threadRef,
      target,
      onSubmit: async (in1) =>
        (await submitTreeChatUserNode(in1.threadRef, in1))._tag === "Success",
      onCleared,
    });
    return (
      <VoiceComposerHarness
        draft={draft}
        submitting={submit.submitting}
        target={target}
        onDraftChange={(text) => updateTreeChatViewDraft(scopeKey, parentId, text)}
        onClose={submit.clearPending}
        onSubmitText={() => {
          const mode = readTreeChatViewState(scopeKey).composerByNodeId[parentId];
          return submit.submitText(draft, mode?.kind === "reply" ? mode.quote : null);
        }}
        onSubmitVoice={submit.submitVoice}
      />
    );
  }

  openTreeChatComposer(scopeKey, parentId, { kind: "reply", quote: "quoted" }, "initial note");
  await using screen = await render(<ReplySubmitHarness />);
  const micCalls = vi.mocked(navigator.mediaDevices.getUserMedia).mock.calls;
  const sendButton = screen.getByRole("button", { name: "Send" });
  const input = screen.getByPlaceholder("Reply...");

  await screen.getByRole("button", { name: "Record audio" }).click();
  await sendButton.click();
  await vi.waitFor(() => expect(releaseUpload).not.toBeNull());
  await input.fill("initial note plus later typing");
  releaseUpload!();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(1));
  expect(postedInputs[0]).toMatchObject({
    text: "initial note",
    quote: "quoted",
    voice: { mimeType: "audio/wav" },
  });
  expect(readTreeChatViewState(scopeKey).draftByNodeId[parentId]).toBe(
    "initial note plus later typing",
  );
  expect(onCleared).not.toHaveBeenCalled();

  shouldFail = true;
  await screen.getByRole("button", { name: "Record audio" }).click();
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  const micCallsBeforeRetries = micCalls.length;

  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(3));
  expect(micCalls).toHaveLength(micCallsBeforeRetries);
  expect(postedInputs[2]).toMatchObject({
    text: "initial note plus later typing",
    quote: "quoted",
    voice: { mimeType: "audio/wav" },
    clientRequestId: postedInputs[1]!.clientRequestId,
  });

  await input.fill("corrected note");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(postedInputs).toHaveLength(4));
  expect(micCalls).toHaveLength(micCallsBeforeRetries);
  expect(postedInputs[3]).toMatchObject({
    text: "corrected note",
    quote: "quoted",
    voice: { mimeType: "audio/wav" },
  });
  expect(postedInputs[3]!.clientRequestId).not.toBe(postedInputs[2]!.clientRequestId);

  shouldFail = false;
  await screen.getByRole("button", { name: "Retry" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(5));
  expect(micCalls).toHaveLength(micCallsBeforeRetries);
  expect(postedInputs[4]).toMatchObject({
    text: "corrected note",
    quote: "quoted",
    voice: { mimeType: "audio/wav" },
    clientRequestId: postedInputs[3]!.clientRequestId,
  });
  expect(readTreeChatViewState(scopeKey).composerByNodeId[parentId]).toBeUndefined();
  expect(readTreeChatViewState(scopeKey).draftByNodeId[parentId]).toBeUndefined();
  expect(onCleared).toHaveBeenCalledTimes(1);

  openTreeChatComposer(scopeKey, parentId, { kind: "reply", quote: "quoted" }, "note with quote");
  shouldFail = true;
  await screen.getByRole("button", { name: "Record audio" }).click();
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(6));
  expect(postedInputs[5]).toMatchObject({ text: "note with quote", quote: "quoted" });
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  clearTreeChatComposerQuote(scopeKey, parentId);
  shouldFail = false;
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(7));
  expect(postedInputs[6]).toMatchObject({
    text: "note with quote",
    voice: { mimeType: "audio/wav" },
  });
  expect(postedInputs[6]!.quote).toBeUndefined();
  expect(postedInputs[6]!.clientRequestId).not.toBe(postedInputs[5]!.clientRequestId);
  expect(readTreeChatViewState(scopeKey).composerByNodeId[parentId]).toBeUndefined();
  expect(readTreeChatViewState(scopeKey).draftByNodeId[parentId]).toBeUndefined();
  expect(onCleared).toHaveBeenCalledTimes(2);

  openTreeChatComposer(scopeKey, parentId, { kind: "reply", quote: "quoted" }, "text retry");
  shouldFail = true;
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(8));
  shouldFail = false;
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(9));
  expect(postedInputs[8]!.clientRequestId).toBe(postedInputs[7]!.clientRequestId);
  openTreeChatComposer(scopeKey, parentId, { kind: "reply", quote: "quoted" }, "next");
  await sendButton.click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(10));
  expect(postedInputs[9]!.clientRequestId).not.toBe(postedInputs[8]!.clientRequestId);
});

it("shows the voice button on the first Tree Chat card of a new local draft thread and passes createThread on submit", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-draft");
  const draftThreadRef: ScopedThreadRef = {
    environmentId: threadRef.environmentId,
    threadId: ThreadId.make("thread-tree-local-draft"),
  };
  const draftId = DraftId.make("draft-tree-voice-1");
  const projectId = ProjectId.make("project-tree-draft");
  const providerInstanceId = ProviderInstanceId.make("provider-audio");

  const settingsAtom = Atom.make<UnifiedSettings | null>({
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultRuntimeMode: "approval-required",
    providerInstances: {
      [providerInstanceId]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        displayName: "Audio Provider",
        config: {},
      },
    },
  });
  using _settings = vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(settingsAtom);
  using _project = vi.spyOn(environmentProjects, "projectAtom").mockReturnValue(
    Atom.make<EnvironmentProject | null>({
      environmentId: draftThreadRef.environmentId,
      id: projectId,
      title: "Plain folder",
      workspaceRoot: "/plain-folder",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    }),
  );
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(
    Atom.make(
      AsyncResult.success({
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    ),
  );

  const postedInputs: TreeChatPostUserNodeInput[] = [];
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_registry, payload) => {
      postedInputs.push(payload.input);
      return Effect.succeed({
        node: makeVoiceNode(
          {
            ...payload.input.voice!,
            status: "pending",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          payload.input.text,
        ),
        latestSeq: 1,
      });
    });

  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      "logical-tree-draft",
      { environmentId: draftThreadRef.environmentId, projectId },
      draftId,
      {
        threadId: draftThreadRef.threadId,
        runtimeMode: "full-access",
        envMode: "worktree",
      },
    );

  try {
    await using screen = await render(
      <VoiceComposerHarness
        draft=""
        threadRef={draftThreadRef}
        target={{ kind: "root" }}
        visible
        onClose={noop}
        onSubmitText={noopAsync}
        onSubmitVoice={async (voice, submission) => {
          const outcome = await submitTreeChatUserNode(draftThreadRef, {
            parentIds: [],
            text: "",
            quote: null,
            voice,
            expectedProjectId: submission.projectId,
            clientRequestId: submission.clientRequestId,
          });
          return outcome._tag === "Success";
        }}
      />,
    );

    const recordButton = screen.getByRole("button", { name: "Record audio" });
    await expect.element(recordButton).toBeVisible();

    await recordButton.click();
    await screen.getByRole("button", { name: "Send" }).click();

    await vi.waitFor(() => expect(postedInputs).toHaveLength(1));
    expect(postedInputs[0]).toMatchObject({
      threadId: draftThreadRef.threadId,
      parentIds: [],
      voice: { mimeType: "audio/wav" },
      createThread: {
        projectId,
        title: "New thread",
        modelSelection: {
          instanceId: providerInstanceId,
          model: "audio-model",
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
    });

    const wsDefault = { envMode: "worktree" as const, startFromOrigin: false };
    const wsGate = Promise.withResolvers<typeof wsDefault>();
    const otherProjectId = ProjectId.make("project-other");
    trackPendingWorkspaceDefault(
      draftId,
      { environmentId: draftThreadRef.environmentId, projectId },
      wsDefault,
      wsGate.promise,
    );
    await recordButton.click();
    await screen.getByRole("button", { name: "Send" }).click();
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical-tree-draft-other",
        { environmentId: draftThreadRef.environmentId, projectId: otherProjectId },
        draftId,
      );
    wsGate.resolve(wsDefault);
    const retryMoved = screen.getByRole("button", { name: "Retry" });
    await expect.element(retryMoved).toBeVisible();
    expect(postedInputs).toHaveLength(1);
    await retryMoved.click();
    await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
    expect(postedInputs[1]).toMatchObject({ createThread: { projectId: otherProjectId } });
  } finally {
    useComposerDraftStore.getState().clearDraftThread(draftId);
  }
});

it("omits threadId during server-model dictation for a new Tree Chat topic while keeping reply context", async () => {
  using _env = setupTreeVoiceTestEnvironment("unused-dictation");
  using cleanup = new DisposableStack();
  const previousAudioGrant = window.localStorage.getItem("t3code:voice-audio-grant:v1");
  cleanup.defer(() => {
    if (previousAudioGrant === null) {
      window.localStorage.removeItem("t3code:voice-audio-grant:v1");
    } else {
      window.localStorage.setItem("t3code:voice-audio-grant:v1", previousAudioGrant);
    }
  });
  window.localStorage.setItem("t3code:voice-raw-audio:v1", "false");
  chooseAudioDestination({ kind: "server-model", environmentId: threadRef.environmentId });

  const contexts: Array<ServerModelDictationContext | undefined> = [];
  const originalFetch = window.fetch.bind(window);
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/voice/server-model/transcribe")) {
      const bodyBytes =
        input instanceof Request
          ? new Uint8Array(await input.arrayBuffer())
          : new Uint8Array(await new Response(init?.body).arrayBuffer());
      contexts.push(decodeServerModelDictationRequest(bodyBytes).context);
      return new Response(JSON.stringify({ text: "dictated text" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  });

  const presentationAtom = Atom.make({
    connection: { phase: "connected" },
    entry: { target: { label: "Tree voice env" } },
    serverConfig: {
      environment: {
        capabilities: {
          serverModelVoiceTranscription: true,
        },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as unknown as EnvironmentPresentation);
  const emptyPresentationAtom = Atom.make<EnvironmentPresentation | null>(null);
  using _presentation = vi
    .spyOn(environmentPresentations, "presentationAtom")
    .mockImplementation((envId) =>
      envId === threadRef.environmentId ? presentationAtom : emptyPresentationAtom,
    );

  const onDraftChange = vi.fn();
  await using screen = await render(
    <VoiceComposerHarness
      draft=""
      target={{ kind: "root" }}
      visible
      onDraftChange={onDraftChange}
      onClose={noop}
      onSubmitText={noopAsync}
      onSubmitVoice={noopAsync}
    />,
  );

  const startButton = screen.getByRole("button", { name: "Start voice input" });
  await expect.element(startButton).toBeVisible();
  await startButton.click();
  const stopButton = screen.getByRole("button", { name: "Stop voice input" });
  await expect.element(stopButton).toBeVisible();
  await stopButton.click();
  await vi.waitFor(() => expect(onDraftChange).toHaveBeenCalledWith("dictated text"));
  expect(contexts).toEqual([{ projectId: ProjectId.make("project-tree-voice") }]);

  const scopeKey = scopedThreadKey(threadRef);
  const parentNodeId = TreeNodeId.make("tc-reply-parent");
  openTreeChatComposer(scopeKey, parentNodeId, { kind: "reply", quote: "quoted branch text" });
  await screen.rerender(
    <VoiceComposerHarness
      draft=""
      target={{ kind: "reply", nodeId: parentNodeId }}
      visible
      onDraftChange={onDraftChange}
      onClose={noop}
      onSubmitText={noopAsync}
      onSubmitVoice={noopAsync}
    />,
  );

  await screen.getByRole("button", { name: "Start voice input" }).click();
  await expect.element(screen.getByRole("button", { name: "Stop voice input" })).toBeVisible();
  await screen.getByRole("button", { name: "Stop voice input" }).click();
  await vi.waitFor(() => expect(contexts).toHaveLength(2));
  expect(contexts[1]).toEqual({
    threadId: threadRef.threadId,
    projectId: ProjectId.make("project-tree-voice"),
    treeParentNodeId: parentNodeId,
    quotedText: "quoted branch text",
  });
});

it("clears a leftover root voice error when a text topic is sent", async () => {
  using _env = setupTreeVoiceTestEnvironment("unused-text-send-clears-error");
  using cleanup = new DisposableStack();
  const previousAudioGrant = window.localStorage.getItem("t3code:voice-audio-grant:v1");
  cleanup.defer(() => {
    if (previousAudioGrant === null) {
      window.localStorage.removeItem("t3code:voice-audio-grant:v1");
    } else {
      window.localStorage.setItem("t3code:voice-audio-grant:v1", previousAudioGrant);
    }
  });
  window.localStorage.setItem("t3code:voice-raw-audio:v1", "false");
  chooseAudioDestination({ kind: "server-model", environmentId: threadRef.environmentId });

  const originalFetch = window.fetch.bind(window);
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/voice/server-model/transcribe")) {
      return new Response(JSON.stringify({ message: "dictation failed" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  });

  const presentationAtom = Atom.make({
    connection: { phase: "connected" },
    entry: { target: { label: "Tree voice env" } },
    serverConfig: {
      environment: {
        capabilities: {
          serverModelVoiceTranscription: true,
        },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as unknown as EnvironmentPresentation);
  const emptyPresentationAtom = Atom.make<EnvironmentPresentation | null>(null);
  using _presentation = vi
    .spyOn(environmentPresentations, "presentationAtom")
    .mockImplementation((envId) =>
      envId === threadRef.environmentId ? presentationAtom : emptyPresentationAtom,
    );

  const postedInputs: TreeChatPostUserNodeInput[] = [];
  let shouldFailPost = true;
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_registry, payload) => {
      postedInputs.push(payload.input);
      if (shouldFailPost) {
        return Effect.fail(new TreeChatError({ code: "internal", message: "offline" }));
      }
      return Effect.succeed({
        node: makeVoiceNode(undefined, payload.input.text),
        latestSeq: postedInputs.length,
      });
    });

  const scopeKey = scopedThreadKey(threadRef);
  function RootComposerHarness() {
    const open = useTreeChatRootComposerOpen(scopeKey);
    const draft = useTreeChatRootDraft(scopeKey);
    const submit = useTreeChatNodeSubmit({
      threadRef,
      target: { kind: "root" },
      onSubmit: async (in1) =>
        (await submitTreeChatUserNode(in1.threadRef, in1))._tag === "Success",
      onCleared: () => patchTreeChatViewState(scopeKey, { rootComposerOpen: false }),
    });
    return (
      <>
        <GlobalVoiceInputIndicator />
        {open ? (
          <VoiceComposerHarness
            draft={draft}
            submitting={submit.submitting}
            target={{ kind: "root" }}
            visible
            onDraftChange={(text) => patchTreeChatViewState(scopeKey, { rootDraft: text })}
            onClose={() => {
              submit.clearPending();
              patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
            }}
            onSubmitText={() => submit.submitText(draft, null)}
            onSubmitVoice={noopAsync}
          />
        ) : null}
      </>
    );
  }

  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "" });
  await using screen = await render(<RootComposerHarness />);

  await screen.getByRole("button", { name: "Start voice input" }).click();
  await expect.element(screen.getByRole("button", { name: "Stop voice input" })).toBeVisible();
  await screen.getByRole("button", { name: "Stop voice input" }).click();
  await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

  await screen.getByPlaceholder("Reply...").fill("typed topic after dictation error");
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(1));
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(true);
  await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

  shouldFailPost = false;
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
  expect(postedInputs[1]).toMatchObject({ text: "typed topic after dictation error" });
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(false);
  expect(page.getByRole("button", { name: "Tree voice thread" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Dismiss voice input error" }).query()).toBeNull();

  patchTreeChatViewState(scopeKey, { rootComposerOpen: true });
  await expect.element(screen.getByRole("button", { name: "Start voice input" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry transcription" }).query()).toBeNull();
});

it("clears a failed raw-audio error when Raw audio is turned off and a text topic is sent", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-raw-off");
  const scopeKey = scopedThreadKey(threadRef);
  const postedInputs: TreeChatPostUserNodeInput[] = [];
  let shouldFailPost = true;
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_registry, payload) => {
      postedInputs.push(payload.input);
      if (shouldFailPost) {
        return Effect.fail(new TreeChatError({ code: "internal", message: "offline" }));
      }
      return Effect.succeed({
        node: makeVoiceNode(undefined, payload.input.text),
        latestSeq: postedInputs.length,
      });
    });

  function RootComposerHarness() {
    const [rawAudio, setRawAudio] = useRawAudioChoice();
    const open = useTreeChatRootComposerOpen(scopeKey);
    const draft = useTreeChatRootDraft(scopeKey);
    const submit = useTreeChatNodeSubmit({
      threadRef,
      target: { kind: "root" },
      onSubmit: async (in1) =>
        (await submitTreeChatUserNode(in1.threadRef, in1))._tag === "Success",
      onCleared: () => patchTreeChatViewState(scopeKey, { rootComposerOpen: false }),
    });
    return (
      <>
        <button type="button" onClick={() => setRawAudio(!rawAudio)}>
          Toggle raw audio
        </button>
        <GlobalVoiceInputIndicator />
        {open ? (
          <VoiceComposerHarness
            draft={draft}
            submitting={submit.submitting}
            target={{ kind: "root" }}
            visible
            onDraftChange={(text) => patchTreeChatViewState(scopeKey, { rootDraft: text })}
            onClose={() => {
              submit.clearPending();
              patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
            }}
            onSubmitText={() => submit.submitText(draft, null)}
            onSubmitVoice={submit.submitVoice}
          />
        ) : null}
      </>
    );
  }

  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "voice caption" });
  await using screen = await render(<RootComposerHarness />);
  const toggleRawAudio = screen.getByRole("button", { name: "Toggle raw audio" });

  await screen.getByRole("button", { name: "Record audio" }).click();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(1));
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();

  await toggleRawAudio.click();
  await expect.element(screen.getByRole("button", { name: "Record again" })).toBeVisible();
  await screen.getByPlaceholder("Reply...").fill("typed fallback");
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(true);
  await toggleRawAudio.click();
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();

  await toggleRawAudio.click();
  await expect.element(screen.getByRole("button", { name: "Record again" })).toBeVisible();
  shouldFailPost = false;
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(3));
  expect(postedInputs[2]).toMatchObject({ text: "typed fallback" });
  expect(readTreeChatViewState(scopeKey).rootComposerOpen).toBe(false);
  expect(page.getByRole("button", { name: "Tree voice thread" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Dismiss voice input error" }).query()).toBeNull();
  expect(treeChatPendingSubmissions.size).toBe(0);

  await toggleRawAudio.click();
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true });
  await expect.element(screen.getByRole("button", { name: "Record audio" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
});

it("preserves a new recording and pending voice submission when an earlier text send finishes after close and reopen", async () => {
  using _env = setupTreeVoiceTestEnvironment("uploaded-tree-reopen");
  using cleanup = new DisposableStack();
  const previousAudioGrant = window.localStorage.getItem("t3code:voice-audio-grant:v1");
  cleanup.defer(() => {
    if (previousAudioGrant === null) {
      window.localStorage.removeItem("t3code:voice-audio-grant:v1");
    } else {
      window.localStorage.setItem("t3code:voice-audio-grant:v1", previousAudioGrant);
    }
  });
  chooseAudioDestination({ kind: "server-model", environmentId: threadRef.environmentId });
  const presentationAtom = Atom.make({
    connection: { phase: "connected" },
    entry: { target: { label: "Tree voice env" } },
    serverConfig: {
      environment: {
        capabilities: {
          serverModelVoiceTranscription: true,
        },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as unknown as EnvironmentPresentation);
  const emptyPresentationAtom = Atom.make<EnvironmentPresentation | null>(null);
  using _presentation = vi
    .spyOn(environmentPresentations, "presentationAtom")
    .mockImplementation((envId) =>
      envId === threadRef.environmentId ? presentationAtom : emptyPresentationAtom,
    );

  const scopeKey = scopedThreadKey(threadRef);
  const postedInputs: TreeChatPostUserNodeInput[] = [];
  const gates: Array<PromiseWithResolvers<boolean>> = [];
  using _postNode = vi
    .spyOn(postTreeChatUserNodeCommand, "run")
    .mockImplementation((_registry, payload) => {
      postedInputs.push(payload.input);
      const gate = gates.shift();
      const seq = postedInputs.length;
      const succeed = () => ({
        node: makeVoiceNode(undefined, payload.input.text),
        latestSeq: seq,
      });
      if (!gate) return Effect.succeed(succeed());
      return Effect.promise(() => gate.promise).pipe(
        Effect.flatMap((ok) =>
          ok
            ? Effect.succeed(succeed())
            : Effect.fail(new TreeChatError({ code: "internal", message: "failed" })),
        ),
      );
    });

  let lastSubmitTextDone: Promise<boolean> | null = null;
  function RootComposer() {
    const draft = useTreeChatRootDraft(scopeKey);
    const submit = useTreeChatNodeSubmit({
      threadRef,
      target: { kind: "root" },
      onSubmit: async (in1) =>
        (await submitTreeChatUserNode(in1.threadRef, in1))._tag === "Success",
      onCleared: () => patchTreeChatViewState(scopeKey, { rootComposerOpen: false }),
    });
    return (
      <VoiceComposerHarness
        draft={draft}
        submitting={submit.submitting}
        target={{ kind: "root" }}
        visible
        onDraftChange={(text) => patchTreeChatViewState(scopeKey, { rootDraft: text })}
        onClose={() => {
          submit.clearPending();
          patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
        }}
        onSubmitText={() => {
          const pending = submit.submitText(draft, null);
          lastSubmitTextDone = pending;
          return pending;
        }}
        onSubmitVoice={submit.submitVoice}
      />
    );
  }
  const otherNodeId = TreeNodeId.make("tc-other-owner");
  function RootComposerHarness() {
    const [rawAudio, setRawAudio] = useRawAudioChoice();
    const open = useTreeChatRootComposerOpen(scopeKey);
    const otherOpen = useTreeChatComposerMap(scopeKey)[otherNodeId]?.kind === "reply";
    return (
      <>
        <button type="button" onClick={() => setRawAudio(!rawAudio)}>
          Toggle raw audio
        </button>
        <GlobalVoiceInputIndicator />
        {open ? <RootComposer /> : null}
        {otherOpen ? (
          <VoiceComposerHarness
            draft=""
            target={{ kind: "reply", nodeId: otherNodeId }}
            visible
            onClose={noop}
            onSubmitText={noopAsync}
            onSubmitVoice={noopAsync}
          />
        ) : null}
      </>
    );
  }

  const firstTextGate = Promise.withResolvers<boolean>();
  gates.push(firstTextGate);
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "first topic" });
  await using screen = await render(<RootComposerHarness />);
  const toggleRawAudio = screen.getByRole("button", { name: "Toggle raw audio" });
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(1));

  await screen.getByRole("button", { name: "Cancel" }).click();
  await vi.waitFor(() => expect(screen.getByPlaceholder("Reply...").query()).toBeNull());
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "new voice caption" });
  await screen.getByRole("button", { name: "Record audio" }).click();
  await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();

  firstTextGate.resolve(true);
  await lastSubmitTextDone;
  await Promise.resolve();
  await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(2));
  expect(postedInputs[1]).toMatchObject({
    text: "new voice caption",
    voice: { mimeType: "audio/wav" },
  });

  const failFirstVoice = Promise.withResolvers<boolean>();
  failFirstVoice.resolve(false);
  const secondTextGate = Promise.withResolvers<boolean>();
  const failNewVoice = Promise.withResolvers<boolean>();
  failNewVoice.resolve(false);
  gates.push(failFirstVoice, secondTextGate, failNewVoice);

  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "old caption" });
  await screen.getByRole("button", { name: "Record audio" }).click();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(3));
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();

  await toggleRawAudio.click();
  await expect.element(screen.getByRole("button", { name: "Record again" })).toBeVisible();
  await screen.getByPlaceholder("Reply...").fill("second topic");
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(4));

  patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
  await vi.waitFor(() => expect(screen.getByPlaceholder("Reply...").query()).toBeNull());
  await toggleRawAudio.click();
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "fresh recording" });
  await screen.getByRole("button", { name: "Dismiss voice input error" }).click();
  await screen.getByRole("button", { name: "Record audio" }).click();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(5));
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  const newVoiceRequestId = postedInputs[4]!.clientRequestId;

  secondTextGate.resolve(true);
  await lastSubmitTextDone;
  await Promise.resolve();
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(6));
  expect(postedInputs[5]).toMatchObject({
    text: "fresh recording",
    voice: { mimeType: "audio/wav" },
    clientRequestId: newVoiceRequestId,
  });

  const originalFetch = window.fetch.bind(window);
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/voice/server-model/transcribe")) {
      return new Response(JSON.stringify({ message: "dictation failed" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  });
  const thirdTextGate = Promise.withResolvers<boolean>();
  gates.push(thirdTextGate);
  await toggleRawAudio.click();
  patchTreeChatViewState(scopeKey, { rootComposerOpen: true, rootDraft: "" });
  await screen.getByRole("button", { name: "Start voice input" }).click();
  await screen.getByRole("button", { name: "Stop voice input" }).click();
  await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
  await screen.getByPlaceholder("Reply...").fill("third topic");
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(postedInputs).toHaveLength(7));

  patchTreeChatViewState(scopeKey, { rootComposerOpen: false });
  await vi.waitFor(() => expect(screen.getByPlaceholder("Reply...").query()).toBeNull());
  openTreeChatComposer(scopeKey, otherNodeId, { kind: "reply", quote: null }, "");
  await screen.getByRole("button", { name: "Start voice input" }).click();
  await screen.getByRole("button", { name: "Stop voice input" }).click();
  await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

  thirdTextGate.resolve(true);
  await lastSubmitTextDone;
  await Promise.resolve();
  await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
});
