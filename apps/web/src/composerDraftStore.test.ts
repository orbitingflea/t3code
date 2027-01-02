import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { makeThreadProjectionFixture } from "./test-fixtures";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";

const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

function toSelections(
  options: Record<string, string | boolean | undefined> | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const result: Array<ProviderOptionSelection> = [];
  if (!options) return result;
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      result.push({ id, value });
    }
  }
  return result;
}
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  clearAllComposerDraftHistory,
  getOrCreateComposerDraftPayloads,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { createMemoryStorage } from "./lib/storage";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  subscribeComposerDraftModelReconciliation,
  clearComposerDraftsEnvironment,
  composerTargetKey,
  markPromotedDraftThreadByRef,
  type resolveDraftPromotionNavigationTarget,
  restoreFailedDraftThread,
  subscribeDraftThreadPromotion,
  subscribeMovedComposerDrafts,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  hydrateImagesFromPersisted,
  partializeComposerDraftStoreState,
  queuedRunEditDraftId,
  useComposerDraftStore,
  DraftId,
} from "./composerDraftStore";
import { waitForDraftHeroTransition } from "./components/chat/draftHeroTransition";
import {
  addPreparingComposerImages,
  getPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { formatTerminalContextReference, type TerminalContextDraft } from "./lib/terminalContext";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File(["report"], "report.pdf", { type: "application/pdf" });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

function makeTerminalContext(input: {
  id: string;
  text?: string;
  terminalId?: string;
  terminalLabel?: string;
  lineStart?: number;
  lineEnd?: number;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.make("thread-dedupe"),
    terminalId: input.terminalId ?? "default",
    terminalLabel: input.terminalLabel ?? "Terminal 1",
    lineStart: input.lineStart ?? 4,
    lineEnd: input.lineEnd ?? 5,
    text: input.text ?? "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    rewindingThreadKeys: new Set(),
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    backgroundSubmissionThreadKeys: {},
    promotedDraftRedirects: {},
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
}

function modelSelection(
  provider: ProviderDriverKind,
  model: string,
  options?: Record<string, string | boolean | undefined>,
): ModelSelection {
  return createModelSelection(defaultInstanceIdForDriver(provider), model, toSelections(options));
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const LEGACY_TEST_ENVIRONMENT_ID = EnvironmentId.make("__legacy__");

function threadKeyFor(
  threadId: ThreadId,
  environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID,
): string {
  if (environmentId === LEGACY_TEST_ENVIRONMENT_ID) {
    return threadId;
  }
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function draftFor(threadId: ThreadId, environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID) {
  const store = useComposerDraftStore.getState().draftsByThreadKey;
  return store[threadKeyFor(threadId, environmentId)] ?? store[threadId] ?? undefined;
}

function draftByKey(key: string) {
  return useComposerDraftStore.getState().draftsByThreadKey[key] ?? undefined;
}

describe("composerDraftStore addImages", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("deduplicates byte-identical images across calls and keeps distinct bytes", () => {
    // Hydrated copies get fresh lastModified values, like a restored stash or draft.
    const persisted = (id: string, fill: number) => ({
      id,
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...new Uint8Array(9).fill(fill)))}`,
    });
    const [first, repeat, different] = hydrateImagesFromPersisted([
      persisted("img-a", 1),
      persisted("img-b", 1),
      persisted("img-c", 2),
    ]);
    const store = useComposerDraftStore.getState();

    expect(store.addImage(threadRef, first!)).toBe(true);
    expect(store.addImage(threadRef, { ...repeat!, previewUrl: "blob:b" })).toBe(false);
    expect(store.addImage(threadRef, different!)).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-a", "img-c"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("keeps images in the order they were added when an earlier one is ready last", () => {
    const store = useComposerDraftStore.getState();
    const slow = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    store.addImages(threadRef, [makeImage({ id: "fast", previewUrl: "blob:fast" })], {
      addition: fast,
    });
    endAttachmentAddition(fast);
    store.addImages(threadRef, [makeImage({ id: "slow", previewUrl: "blob:slow", sizeBytes: 6 })], {
      addition: slow,
    });
    endAttachmentAddition(slow);
    // No addition, like the preview element picker's screenshot: appended.
    store.addImage(threadRef, makeImage({ id: "picked", previewUrl: "blob:picked", sizeBytes: 7 }));

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.images.map((image) => image.id)).toEqual([
      "slow",
      "fast",
      "picked",
    ]);
  });

  it("saves images in draft order when an earlier one is saved last", async () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    store.addImages(threadRef, [first, second]);
    for (const image of [second, first]) {
      const { id, name, mimeType, sizeBytes } = image;
      const dataUrl = `data:${mimeType};base64,AA==`;
      await store.appendPersistedAttachments(
        threadRef,
        [image],
        [{ id, name, mimeType, sizeBytes, dataUrl }],
      );
    }

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.persistedAttachments.map(({ id }) => id),
    ).toEqual(["first", "second"]);
  });

  it("replaces an edited image in place and keeps its last save on disk when moved", () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    const threadKey = queuedRunEditDraftId(threadRef, "run:edit");
    store.addImages(threadKey, [first, second]);
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: {
          ...state.draftsByThreadKey[threadKey]!,
          persistedAttachments: [first, second].map(({ id, name, mimeType, sizeBytes }) => ({
            id,
            name,
            mimeType,
            sizeBytes,
            dataUrl: `data:${mimeType};base64,AA==`,
          })),
        },
      },
    }));
    const edited = new File([new Uint8Array(12).fill(3)], "second.png", { type: "image/png" });

    const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    expect(store.replaceImageFile(threadKey, "second", edited)).toBe(true);
    store.moveComposerContent(threadKey, threadRef);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images.map((image) => image.id)).toEqual(["first", "second"]);
    expect(draft?.images[1]).toMatchObject({ file: edited, sizeBytes: 12 });
    expect(draft?.images[1]?.previewUrl).not.toBe("blob:second");
    expect(draft?.persistedAttachments.map((attachment) => attachment.id)).toEqual(["first"]);
    const moved = partializeComposerDraftStoreState(useComposerDraftStore.getState(), saved);
    expect(moved.draftsByThreadKey[threadKey]).toBeUndefined();
    expect(moved.draftsByThreadKey[scopedThreadKey(threadRef)]?.attachments).toEqual(
      saved.draftsByThreadKey[threadKey]?.attachments,
    );
    expect(revokeSpy).toHaveBeenCalledWith("blob:second");
    expect(store.replaceImageFile(threadRef, "missing", edited)).toBe(false);
  });
});

describe("composerDraftStore file attachments", () => {
  const threadId = ThreadId.make("thread-files");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("persists uploaded file references and pending needs-reattach markers without file contents", () => {
    const store = useComposerDraftStore.getState();
    store.addFiles(threadRef, [
      { ...makeFile("file-1"), source: { _tag: "pasted-text" as const } },
      { ...makeFile("file-pending"), name: "pending.pdf" },
    ]);
    store.setFileUpload(threadRef, "file-1", TEST_ENVIRONMENT_ID, "pending-report-pdf");

    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    expect(persisted.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual(
      [
        {
          id: "file-1",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
          attachmentId: "pending-report-pdf",
          environmentId: TEST_ENVIRONMENT_ID,
          source: { _tag: "pasted-text" },
        },
        {
          id: "file-pending",
          name: "pending.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
        },
      ],
    );

    const hydratedFiles = merge(persisted, useComposerDraftStore.getState()).draftsByThreadKey[
      threadKeyFor(threadId, TEST_ENVIRONMENT_ID)
    ]?.files;
    expect(hydratedFiles).toEqual([
      {
        type: "file",
        id: "file-1",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
        uploadedAttachmentId: "pending-report-pdf",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
        source: { _tag: "pasted-text" },
      },
      {
        type: "file",
        id: "file-pending",
        name: "pending.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
      },
    ]);
    expect(composerFileNeedsReattach(hydratedFiles![0]!)).toBe(false);
    expect(composerFileNeedsReattach(hydratedFiles![1]!)).toBe(true);
  });

  it("enforces the combined file and image limit across separate updates", () => {
    const store = useComposerDraftStore.getState();
    const images = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
      makeImage({
        id: `image-${index}`,
        name: `image-${index}.png`,
        previewUrl: `blob:image-${index}`,
      }),
    );
    store.addImages(threadRef, images);
    store.addFiles(threadRef, [
      makeFile("file-accepted"),
      { ...makeFile("file-overflow"), name: "other.pdf" },
    ]);
    expect(
      store.addImage(
        threadRef,
        makeImage({ id: "image-overflow", name: "overflow.png", previewUrl: "blob:overflow" }),
      ),
    ).toBe(false);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
    expect(draft?.files.map((file) => file.id)).toEqual(["file-accepted"]);
  });
});

describe("composerDraftStore terminal contexts", () => {
  const threadId = ThreadId.make("thread-dedupe");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("sanitizes malformed persisted drafts during merge", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: "not-an-array",
            terminalContexts: "not-an-array",
            provider: "bogus-provider",
            modelOptions: "not-an-object",
          },
        },
        draftThreadsByThreadId: "not-an-object",
        projectDraftThreadIdByProjectKey: "not-an-object",
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadKey[threadKeyFor(threadId)]).toBeUndefined();
    expect(mergedState.draftThreadsByThreadKey).toEqual({});
    expect(mergedState.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual({});
  });
});

/** The saved drafts, with each picture read from the entry its draft names. */
function readSavedDrafts(storage: ReturnType<typeof createMemoryStorage>) {
  const { state } = JSON.parse(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
  for (const draft of Object.values<{ attachments: Array<{ dataUrl: unknown }> }>(
    state.draftsByThreadKey,
  )) {
    for (const attachment of draft.attachments) {
      attachment.dataUrl = storage.getItem(attachment.dataUrl as string);
    }
  }
  return state.draftsByThreadKey;
}

describe("composerDraftStore context persistence", () => {
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("context-persistence"));
  const annotation: PreviewAnnotationPayload = {
    id: "retry-note",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    comment: "Keep the cart after a failed payment",
    elements: [],
    regions: [{ id: "error-region", rect: { x: 10, y: 20, width: 100, height: 50 } }],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-09-06T10:00:00.000Z",
  };

  beforeEach(resetComposerDraftStore);

  it("preserves snapshots and inline positions through repeated persistence and hydration", () => {
    const terminal = {
      ...makeTerminalContext({ id: "checkout-console" }),
      threadId: threadRef.threadId,
    };
    const store = useComposerDraftStore.getState();
    store.addTerminalContexts(threadRef, [terminal]);
    store.addPreviewAnnotation(threadRef, annotation);
    const terminalLink = formatTerminalContextReference(terminal);
    const prompt = `Inspect ${terminalLink}. Apply [Retry note](t3-context://v1/preview-annotation/preview-annotation_retry-note). Compare ${terminalLink} again.`;
    store.setPrompt(threadRef, prompt);
    let state = useComposerDraftStore.getState();
    const merge = useComposerDraftStore.persist.getOptions().merge!;

    for (let reload = 0; reload < 3; reload++) {
      state = merge(
        JSON.parse(JSON.stringify(partializeComposerDraftStoreState(state))),
        useComposerDraftStore.getInitialState(),
      );
      const draft = state.draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft?.prompt).toBe(prompt);
      expect(draft?.terminalContexts).toEqual([terminal]);
      expect(draft?.previewAnnotations).toEqual([annotation]);
    }
  });

  // regression: #65349 a desktop crash brought back an older draft Chromium had already committed
  it("asks the desktop app to commit a draft once it is saved", async () => {
    const storage = createMemoryStorage();
    const committed: unknown[] = [];
    const flushLocalStorage = async () => {
      committed.push(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY));
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { desktopBridge: { flushLocalStorage } }),
    );
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { useComposerDraftStore: store } = await import("./composerDraftStore");
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("crash-thread"));
      store.getState().setPrompt(threadRef, "the new text");
      await vi.advanceTimersByTimeAsync(300);
      expect(committed.at(-1)).toContain("the new text");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  // regression: #35010 typing a draft in one tab erased drafts another tab saved after it loaded
  it("keeps a draft another tab saved after this tab loaded", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const thisTab = await import("./composerDraftStore");
      vi.resetModules();
      const otherTab = await import("./composerDraftStore");
      const betaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("beta-new-thread"));
      const alphaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("alpha-new-thread"));

      otherTab.useComposerDraftStore.getState().setPrompt(betaRef, "beta draft");
      await vi.advanceTimersByTimeAsync(300);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: COMPOSER_DRAFT_STORAGE_KEY }),
      );
      const before = sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      thisTab.useComposerDraftStore.getState().setPrompt(alphaRef, "alpha draft");
      vi.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(before);

      window.dispatchEvent(new Event("beforeunload"));
      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(betaRef)]?.prompt).toBe("beta draft");
      expect(saved.state.draftsByThreadKey[scopedThreadKey(alphaRef)]?.prompt).toBe("alpha draft");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  describe("a draft open in two tabs", () => {
    type DraftStore = typeof useComposerDraftStore;
    type DraftActions = ReturnType<DraftStore["getState"]>;
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("two-tab-thread"));
    const image = {
      id: "first",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,AA==",
    };
    let sharedStorage: ReturnType<typeof createMemoryStorage>;

    beforeEach(() => {
      sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    const openStore = async (): Promise<DraftStore> => {
      vi.resetModules();
      return (await import("./composerDraftStore")).useComposerDraftStore;
    };
    const savedDraft = () => readSavedDrafts(sharedStorage)[scopedThreadKey(threadRef)];
    const saveFirstImage = async (uploader: DraftActions) => {
      uploader.setPrompt(threadRef, "uploader draft");
      uploader.addImages(threadRef, hydrateImagesFromPersisted([image]));
      await uploader.syncPersistedAttachments(threadRef, [image]);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    };
    /** Both tabs load what `seed` saved. */
    const openTabs = async (seed: (uploader: DraftActions) => void) => {
      const uploader = (await openStore()).getState();
      seed(uploader);
      await vi.advanceTimersByTimeAsync(300);
      const editorStore = await openStore();
      return { uploader, editor: editorStore.getState(), editorStore };
    };
    const openEditorBeforeUpload = async (seed: (uploader: DraftActions) => void) => {
      const { uploader, editor } = await openTabs(seed);
      await saveFirstImage(uploader);
      return editor;
    };
    const seedText = (uploader: DraftActions) => uploader.setPrompt(threadRef, "draft");
    const seedSettings = (uploader: DraftActions) =>
      uploader.setRuntimeMode(threadRef, "approval-required");

    it("distinguishes another tab's unsent work from a draft just cleared here", async () => {
      const { uploader, editor } = await openTabs(seedSettings);
      const { hasComposerDraftFromAnotherTab } = await import("./composerDraftStore");
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(false);

      seedText(uploader);
      await vi.advanceTimersByTimeAsync(300);
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(true);

      editor.setPrompt(threadRef, "local draft");
      await vi.advanceTimersByTimeAsync(300);
      editor.setPrompt(threadRef, "");
      expect(hasComposerDraftFromAnotherTab(threadRef)).toBe(false);
    });

    it("keeps the first image the other tab saved when this tab edits the prompt", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      editor.setPrompt(threadRef, "edited draft");
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "edited draft", attachments: [image] });
    });

    it("does not give the other tab's image to a follow-up typed right after a send", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      editor.setPrompt(threadRef, "sent message");
      editor.clearComposerContent(threadRef);
      editor.setPrompt(threadRef, "follow-up");
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "follow-up", attachments: [] });
    });

    it("keeps the other tab's image when a discarded draft is restored before it is saved", async () => {
      const { uploader, editor, editorStore } = await openTabs(seedText);
      await saveFirstImage(uploader);
      const key = scopedThreadKey(threadRef);
      const discarded = editorStore.getState().draftsByThreadKey[key]!;
      editor.clearComposerContent(threadRef);
      editorStore.setState((state) => ({
        draftsByThreadKey: { ...state.draftsByThreadKey, [key]: discarded },
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });

    // regression: #65246 every pause in typing wrote the pictures of all unsent drafts again
    it("moves pictures out of an older save once, then writes only text", async () => {
      const key = scopedThreadKey(threadRef);
      const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("no-picture"));
      const older = JSON.stringify({
        version: 9,
        state: {
          draftsByThreadKey: { [key]: { prompt: "older", attachments: [image] } },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, older);
      const save = sharedStorage.setItem;
      const write = vi.spyOn(sharedStorage, "setItem");
      const pictureWrites = () =>
        write.mock.calls.filter(([, value]) => value.includes(image.dataUrl));
      const editor = (await openStore()).getState();

      // A full storage refuses the picture's own entry: the older save must stay whole.
      write.mockImplementation((name, value) => {
        if (value === image.dataUrl) throw new Error("QuotaExceededError");
        save(name, value);
      });
      editor.setPrompt(otherRef, "a");
      await vi.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(older);

      write.mockClear();
      write.mockImplementation(save);
      for (const prompt of ["ab", "abc", "abcd"]) {
        editor.setPrompt(otherRef, prompt);
        await vi.advanceTimersByTimeAsync(300);
      }
      expect(pictureWrites()).toHaveLength(1);
      expect(savedDraft()).toMatchObject({ prompt: "older", attachments: [image] });

      const [pictureKey] = pictureWrites()[0]!;
      const reloaded = (await openStore()).getState();
      expect(reloaded.getComposerDraft(threadRef)?.persistedAttachments).toEqual([image]);
      reloaded.clearComposerContent(threadRef);
      await vi.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(pictureKey)).toBeNull();
    });

    it("leaves the other tab's draft alone after a send with no follow-up", async () => {
      const editor = await openEditorBeforeUpload(seedSettings);
      editor.setPrompt(threadRef, "sent message");
      editor.clearComposerContent(threadRef);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });
  });

  // regression: #69749 text typed while storage was full disappeared on reload without a word
  it("warns when a full storage refuses a text draft", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { toastManager } = await import("./components/ui/toast");
      const notify = vi.spyOn(toastManager, "add");
      const store = (await import("./composerDraftStore")).useComposerDraftStore.getState();
      store.setPrompt(threadRef, "saved");
      await vi.advanceTimersByTimeAsync(300);
      expect(readSavedDrafts(sharedStorage)[scopedThreadKey(threadRef)]?.prompt).toBe("saved");
      expect(notify).not.toHaveBeenCalled();

      vi.spyOn(sharedStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Storage is full", "QuotaExceededError");
      });
      store.setPrompt(threadRef, "saved, then edited");
      await vi.advanceTimersByTimeAsync(300);
      expect(readSavedDrafts(sharedStorage)[scopedThreadKey(threadRef)]?.prompt).toBe("saved");
      expect(notify).toHaveBeenCalled();

      vi.mocked(sharedStorage.setItem).mockRestore();
      window.dispatchEvent(new Event("beforeunload"));
      expect(readSavedDrafts(sharedStorage)[scopedThreadKey(threadRef)]?.prompt).toBe(
        "saved, then edited",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("saves the text beside a picture that does not fit", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { toastManager } = await import("./components/ui/toast");
      const notify = vi.spyOn(toastManager, "add");
      const store = (await import("./composerDraftStore")).useComposerDraftStore;
      const image = makeImage({ id: "img-large", previewUrl: "blob:img-large" });
      const dataUrl = "data:image/png;base64,AA==";
      const save = sharedStorage.setItem;
      vi.spyOn(sharedStorage, "setItem").mockImplementation((name, value) => {
        if (value === dataUrl) throw new DOMException("Storage is full", "QuotaExceededError");
        save(name, value);
      });
      const { id, name, mimeType, sizeBytes } = image;
      store.getState().setPrompt(threadRef, "text beside it");
      store.getState().addImage(threadRef, image);
      await store
        .getState()
        .syncPersistedAttachments(threadRef, [{ id, name, mimeType, sizeBytes, dataUrl }]);
      await vi.advanceTimersByTimeAsync(300);

      const key = scopedThreadKey(threadRef);
      expect(readSavedDrafts(sharedStorage)[key]).toMatchObject({
        prompt: expect.stringContaining("text beside it"),
        attachments: [],
      });
      expect(store.getState().draftsByThreadKey[key]?.nonPersistedImageIds).toEqual([id]);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("keeps a new image saved when its verification flush cannot read storage", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const tab = await import("./composerDraftStore");
      const store = tab.useComposerDraftStore.getState();
      store.setPrompt(threadRef, "with image");
      await vi.advanceTimersByTimeAsync(300);

      const image = makeImage({ id: "img-retry", previewUrl: "blob:img-retry" });
      store.addImage(threadRef, image);
      const attachment = {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: "data:image/png;base64,AA==",
      };
      vi.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      expect(await store.syncPersistedAttachments(threadRef, [attachment])).toBe(false);

      const draft = () =>
        tab.useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft()?.persistedAttachments).toEqual([attachment]);
      expect(draft()?.nonPersistedImageIds).toEqual([image.id]);
      window.dispatchEvent(new Event("beforeunload"));
      expect(draft()?.nonPersistedImageIds).toEqual([]);
      expect(readSavedDrafts(sharedStorage)[scopedThreadKey(threadRef)]?.attachments).toEqual([
        attachment,
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.make("project-a");
  const otherProjectId = ProjectId.make("project-b");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, otherProjectId);
  const remoteProjectRef = scopeProjectRef(OTHER_TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-a");
  const otherThreadId = ThreadId.make("thread-b");
  const draftId = DraftId.make("draft-a");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("clears composer data for one environment without touching another", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, otherThreadId);
    const localQueuedEditDraftId = queuedRunEditDraftId(localThreadRef, "run:local");
    const remoteQueuedEditDraftId = queuedRunEditDraftId(remoteThreadRef, "run:remote");
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
      store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, {
        threadId: otherThreadId,
      });
      store.setPrompt(localDraftId, "local draft");
      store.setPrompt(remoteDraftId, "remote draft");
      store.addImage(localDraftId, makeImage({ id: "img-local", previewUrl: "blob:local-draft" }));
      store.setPrompt(localThreadRef, "local thread draft");
      store.setPrompt(remoteThreadRef, "remote thread draft");
      store.setPrompt(localQueuedEditDraftId, "local queued edit");
      store.addImage(
        localQueuedEditDraftId,
        makeImage({ id: "img-local-queued", previewUrl: "blob:local-queued-edit" }),
      );
      store.setPrompt(remoteQueuedEditDraftId, "remote queued edit");
      useComposerDraftStore.setState({
        rewindingThreadKeys: new Set([
          threadKeyFor(threadId, TEST_ENVIRONMENT_ID),
          threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
        ]),
      });

      onTestFinished(clearAllComposerDraftHistory);
      const cachedChips = (draftKey: string) =>
        getOrCreateComposerDraftPayloads(
          draftKey,
          () => new Set(["deleted chip"]),
          (chips) => chips.clear(),
        );
      // An emptied draft keeps its undo history without a store row.
      const emptiedLocalChips = cachedChips(
        composerTargetKey(scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-emptied"))),
      );
      const localDraftChips = cachedChips(localDraftId);
      const remoteThreadChips = cachedChips(composerTargetKey(remoteThreadRef));

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      expect(emptiedLocalChips.size).toBe(0);
      expect(localDraftChips.size).toBe(0);
      expect(remoteThreadChips.size).toBe(1);

      const next = useComposerDraftStore.getState();
      expect([...next.rewindingThreadKeys]).toEqual([
        threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
      ]);
      expect(next.getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(next.getDraftThreadByProjectRef(remoteProjectRef)).not.toBeNull();
      expect(next.getComposerDraft(localDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteDraftId)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localThreadRef)).toBeNull();
      expect(next.getComposerDraft(remoteThreadRef)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localQueuedEditDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteQueuedEditDraftId)?.prompt).toBe("remote queued edit");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-draft");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-queued-edit");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("restores a failed draft without changing the fresh draft", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const sentDraft = useComposerDraftStore.getState().getDraftSession(draftId)!;
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    const freshId = DraftId.make("fresh-background-draft");
    store.setProjectDraftThreadId(projectRef, freshId, { threadId: ThreadId.make("fresh-thread") });
    store.setPrompt(freshId, "new work");
    store.setDraftThreadContext(draftId, { branch: "retry-base" });
    restoreFailedDraftThread(draftId, sentDraft, ThreadId.make("retry-thread"));
    store.setPrompt(draftId, "retry work");
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(
      "retry-thread",
    );
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch).toBe("retry-base");
    expect(draftByKey(freshId)?.prompt).toBe("new work");
    expect(draftByKey(draftId)?.prompt).toBe("retry work");
  });

  it("restores a sent draft unpromoted when reloaded before its uploads finish", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "unsent message");
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    const upload = Promise.withResolvers<void>();
    store.clearComposerContent(draftId, { keepSavedUntil: upload.promise });
    const reload = () =>
      useComposerDraftStore.persist.getOptions().merge!(
        JSON.parse(
          JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
        ),
        useComposerDraftStore.getInitialState(),
      );

    const duringUpload = reload();
    expect(duringUpload.draftThreadsByThreadKey[draftId]?.promotedTo).toBeNull();
    expect(duringUpload.draftsByThreadKey[draftId]?.prompt).toBe("unsent message");

    upload.resolve();
    await upload.promise;
    expect(reload().draftThreadsByThreadKey[draftId]?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
  });

  it("clears stale upload metadata when retargeting a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    const hydratedFile: ComposerFileAttachment = {
      ...makeFile("file-cross-environment"),
      file: null,
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.addFiles(draftId, [hydratedFile]);

    store.setProjectDraftThreadId(otherProjectRef, draftId, { threadId });
    expect(store.getComposerDraft(draftId)?.files[0]).toMatchObject({
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    });

    store.setProjectDraftThreadId(remoteProjectRef, draftId, { threadId });

    const file = store.getComposerDraft(draftId)?.files[0];
    expect(file).toMatchObject({
      id: hydratedFile.id,
      file: null,
    });
    expect(file?.uploadedAttachmentId).toBeUndefined();
    expect(file?.uploadEnvironmentId).toBeUndefined();
    expect(file && composerFileNeedsReattach(file)).toBe(true);
  });
  it("clears stale upload metadata when retargeting a draft to another environment via setProjectDraftThreadId", () => {
    const store = useComposerDraftStore.getState();
    const hydratedFile: ComposerFileAttachment = {
      ...makeFile("file-cross-environment"),
      file: null,
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    const retarget = (target: typeof projectRef) => {
      store.setProjectDraftThreadId(target, draftId, { threadId });
    };

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.addFiles(draftId, [hydratedFile]);

    retarget(otherProjectRef);
    expect(store.getComposerDraft(draftId)?.files[0]).toMatchObject({
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    });

    retarget(remoteProjectRef);

    const file = store.getComposerDraft(draftId)?.files[0];
    expect(file).toMatchObject({
      id: hydratedFile.id,
      file: null,
    });
    expect(file?.uploadedAttachmentId).toBeUndefined();
    expect(file?.uploadEnvironmentId).toBeUndefined();
    expect(file && composerFileNeedsReattach(file)).toBe(true);
  });
});

function modelReconciliationHarness(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialStatus: EnvironmentShellStatus = "live",
) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const selectedThreadId = ThreadId.make("another-selected-thread");
  const thread: OrchestrationV2ThreadShell = {
    ...makeThreadProjectionFixture().thread,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 0,
    projects: [],
    archivedThreads: [],
    threads: [
      { ...thread, id: threadId },
      { ...thread, id: selectedThreadId },
    ],
  };
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some(initialSnapshot),
    status: initialStatus,
  });
  const shellResultAtom = Atom.map(shellStateAtom, AsyncResult.success);
  const snapshotAtom = createEnvironmentSnapshotAtom(() => shellResultAtom)(environmentId);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  // A pick sent to the thread: shown over the durable snapshot until it settles.
  const inFlightPickAtom = Atom.make<ModelSelection | null>(null);
  const visibleSnapshotAtom = Atom.make((get) => {
    const snapshot = get(snapshotAtom);
    const pick = get(inFlightPickAtom);
    if (!snapshot || !pick) return snapshot;
    return {
      ...snapshot,
      threads: snapshot.threads.map((candidate) =>
        candidate.id === threadId ? { ...candidate, modelSelection: pick } : candidate,
      ),
    };
  });
  const pendingThreadIdsAtom = Atom.map(
    inFlightPickAtom,
    (pick): ReadonlySet<ThreadId> => new Set(pick ? [threadId] : []),
  );
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => visibleSnapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const selectedShell = shells.threadShellAtom({ environmentId, threadId: selectedThreadId });
  onTestFinished(registry.mount(selectedShell));
  onTestFinished(
    subscribeComposerDraftModelReconciliation({
      registry,
      threadShellAtom: shells.threadShellAtom,
      threadRefsAtom: shells.threadRefsAtom,
      shellStateAtom: () => shellResultAtom,
      pendingThreadIdsAtom: () => pendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    showInFlightPick(pick: ModelSelection | null) {
      registry.set(inFlightPickAtom, pick);
      flush();
    },
    setStatus(status: EnvironmentShellStatus) {
      registry.set(shellStateAtom, { ...registry.get(shellStateAtom), status });
      flush();
    },
    update(changes: Partial<OrchestrationV2ThreadShell>, status?: EnvironmentShellStatus) {
      const state = registry.get(shellStateAtom);
      const snapshot = Option.getOrThrow(state.snapshot);
      registry.set(shellStateAtom, {
        ...state,
        status: status ?? state.status,
        snapshot: Option.some(
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...snapshot.threads[0]!, ...changes },
          }),
        ),
      });
      flush();
      expect(registry.get(selectedShell)?.id).toBe(selectedThreadId);
    },
    model: () => registry.get(shells.threadShellAtom({ environmentId, threadId }))!.modelSelection,
  };
}

type PromotionShell = NonNullable<
  Parameters<typeof resolveDraftPromotionNavigationTarget>[0]["serverThread"]
>;

function draftPromotionHarness() {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const threadRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([]);
  const shellAtoms = new Map<string, Atom.Writable<PromotionShell | null>>();
  const shellAtom = (ref: ScopedThreadRef) => {
    const key = scopedThreadKey(ref);
    let atom = shellAtoms.get(key);
    if (!atom) {
      atom = Atom.make<PromotionShell | null>(null);
      shellAtoms.set(key, atom);
    }
    return atom;
  };
  onTestFinished(
    subscribeDraftThreadPromotion({ registry, threadRefsAtom, threadShellAtom: shellAtom }),
  );
  flush();
  return {
    flush,
    arrive(ref: ScopedThreadRef, shell: PromotionShell | null = null) {
      registry.set(shellAtom(ref), shell);
      registry.set(threadRefsAtom, [...registry.get(threadRefsAtom), ref]);
      flush();
    },
    updateShell(ref: ScopedThreadRef, shell: PromotionShell) {
      registry.set(shellAtom(ref), shell);
      flush();
    },
  };
}

it("takes an unsent draft along when its thread moves to another machine", async () => {
  resetComposerDraftStore();
  const here = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-moving"));
  const there = scopeThreadRef(EnvironmentId.make("environment-there"), ThreadId.make("moved"));
  type Shell = Pick<EnvironmentThreadShell, "handoff">;
  const move = { handoffId: "handoff", environmentId: there.environmentId, label: "There" };
  const shellAtom = Atom.make<Shell | null>({ handoff: { ...move, state: "departing" } });
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  onTestFinished(
    subscribeMovedComposerDrafts({
      registry,
      threadRefsAtom: Atom.make<ReadonlyArray<ScopedThreadRef>>([here]),
      threadShellAtom: () => shellAtom,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    }),
  );
  const store = useComposerDraftStore.getState();
  store.setPrompt(here, "Half-written message");
  const preparing = {
    id: "preparing",
    name: "shot.png",
    file: new File(["image"], "shot.png", { type: "image/png" }),
    hidden: false,
  };
  addPreparingComposerImages(composerTargetKey(here), [preparing]);
  expect(store.getComposerDraft(here)?.prompt).toBe("Half-written message");

  registry.set(shellAtom, {
    handoff: { ...move, state: "departed", threadId: there.threadId },
  });

  expect(store.getComposerDraft(there)?.prompt).toBe("Half-written message");
  expect(store.getComposerDraft(here)).toBeNull();
  // The placeholder follows in a microtask, after any finished image has joined.
  await Promise.resolve();
  expect(getPreparingComposerImages(composerTargetKey(here))).toEqual([]);
  expect(getPreparingComposerImages(composerTargetKey(there))).toEqual([preparing]);
});

describe("composerDraftStore draft promotion", () => {
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-promotion"));
  const draftId = DraftId.make("draft-promotion");
  const threadId = ThreadId.make("thread-promotion");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const preparingRun = {
    runId: RunId.make("run-promotion"),
    status: "preparing" as const,
    requestedAt: "2026-03-29T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  };

  beforeEach(resetComposerDraftStore);

  it("marks a draft promoting when its reserved thread arrives, then finalizes into it", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "typed during setup");
    h.flush();
    expect(store.getDraftSession(draftId)?.promotedTo).toBeNull();

    h.arrive(threadRef, { latestRun: preparingRun, latestUserMessageAt: null });
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toEqual(
      threadRef,
    );

    h.updateShell(threadRef, {
      latestRun: preparingRun,
      latestUserMessageAt: "2026-03-29T00:00:00.000Z",
    });
    await waitForDraftHeroTransition();

    const state = useComposerDraftStore.getState();
    expect(state.getDraftSession(draftId)).toBeNull();
    expect(state.getPromotedDraftRedirect(draftId)).toEqual(threadRef);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("typed during setup");
  });
});

describe("composerDraftStore modelSelection", () => {
  const threadId = ThreadId.make("thread-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("retains a pick matching cached state until the live shell confirms it", () => {
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId, "cached");
    const pick = h.model();
    useComposerDraftStore.getState().setModelSelection(threadRef, pick, { explicit: true });
    h.flush();
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(before?.modelSelectionByProvider[pick.instanceId]).toEqual(pick);

    for (const status of ["empty", "synchronizing", "cached"] as const) {
      h.setStatus(status);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, model: "remote-model" } }, "live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.update({ modelSelection: pick }, "synchronizing");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.setStatus("live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("releases only the latest accepted pick after consecutive model picks", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "keep this follow-up");
    const select = () => {
      store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.5"), {
        explicit: true,
      });
    };
    select();
    const first = draftFor(threadId, TEST_ENVIRONMENT_ID)!.modelSelectionByProvider[
      CODEX_INSTANCE
    ]!;
    select();
    const latest = draftFor(threadId, TEST_ENVIRONMENT_ID)!;

    store.releaseModelSelection(threadRef, first);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBe(latest);
    store.releaseModelSelection(threadRef, latest.modelSelectionByProvider[CODEX_INSTANCE]!);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider).toEqual({});
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep this follow-up");
  });
});

describe("composerDraftStore model seed migration", () => {
  const staleDraftId = DraftId.make("draft-legacy-stale-model");
  const explicitDraftId = DraftId.make("draft-legacy-explicit-model");
  const typedDraftId = DraftId.make("draft-legacy-typed-model");
  const staleThreadId = ThreadId.make("thread-legacy-stale-model");
  const explicitThreadId = ThreadId.make("thread-legacy-explicit-model");
  const typedThreadId = ThreadId.make("thread-legacy-typed-model");
  const serverThreadId = ThreadId.make("thread-server-model");
  const serverThreadKey = scopedThreadKey(scopeThreadRef(TEST_ENVIRONMENT_ID, serverThreadId));
  const projectId = ProjectId.make("project-model-migration");
  const logicalProjectKey = `${TEST_ENVIRONMENT_ID}:/tmp/project-model-migration`;

  const draftThread = (threadId: ThreadId) => ({
    threadId,
    environmentId: TEST_ENVIRONMENT_ID,
    projectId,
    logicalProjectKey,
    createdAt: "2026-08-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    envMode: "local",
    startFromOrigin: false,
    promotedTo: null,
  });

  beforeEach(async () => {
    resetComposerDraftStore();
    await useComposerDraftStore.persist.clearStorage();
  });

  afterEach(async () => {
    await useComposerDraftStore.persist.clearStorage();
  });

  it("strips seeded models only from empty draft sessions when upgrading storage", async () => {
    vi.useFakeTimers();
    try {
      const staleSelection = modelSelection(CODEX_DRIVER, "gpt-5.4");
      const stickySelection = modelSelection(CODEX_DRIVER, "gpt-5.6-terra", {
        reasoningEffort: "xhigh",
      });
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 8,
        state: {
          draftsByThreadKey: {
            [staleDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              runtimeMode: "approval-required",
            },
            [typedDraftId]: {
              prompt: "keep this prompt",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
            [explicitDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              modelSelectionExplicit: true,
            },
            [serverThreadKey]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
          },
          draftThreadsByThreadKey: {
            [staleDraftId]: draftThread(staleThreadId),
            [explicitDraftId]: draftThread(explicitThreadId),
            [typedDraftId]: draftThread(typedThreadId),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [logicalProjectKey]: staleDraftId,
          },
          stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
          stickyActiveProvider: CODEX_INSTANCE,
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(draftByKey(staleDraftId)).toMatchObject({
        modelSelectionByProvider: {},
        activeProvider: null,
        runtimeMode: "approval-required",
      });
      expect(draftByKey(typedDraftId)).toMatchObject({
        prompt: "keep this prompt",
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(draftByKey(explicitDraftId)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
        modelSelectionExplicit: true,
      });
      expect(draftByKey(serverThreadKey)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[staleDraftId]).toMatchObject({
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey,
      });
      expect(useComposerDraftStore.getState()).toMatchObject({
        stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
        stickyActiveProvider: CODEX_INSTANCE,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
