import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { createRef, useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { act, render, stubGlobal } from "../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../components/ComposerPromptEditorTiptap";
import { ComposerContextActionsContext } from "../components/composerContextActions";
import { composerContextRecordsFromDraft } from "../components/composerContextPresentation";
import { findAssistantCitationOccurrence } from "../components/chat/assistantCitationCommentDismissal";
import { createComposerFileAttachment } from "../components/chat/composerAttachmentFiles";
import { useQueuedRunEdit } from "../components/chat/useQueuedRunEdit";
import { recordingFile } from "../components/files/voiceWaveform";
import { toastManager } from "../components/ui/toast";
import {
  type ComposerFileAttachment,
  composerTargetKey,
  queuedRunEditDraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { fileContextReference } from "../lib/composerContextRecords";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { useRetainedVoiceInputSession, type VoiceInputSession } from "../speech/voiceInputSession";
import { useRecordingUndo } from "./cancelledVoice";
import {
  assistantCitationRecordingOffset,
  useCitationVoiceSubmission,
  useComposerVoiceRecordings,
} from "./voiceRecordings";

const ENV_ID = EnvironmentId.make("environment");
const THREAD_A = scopeThreadRef(ENV_ID, ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(ENV_ID, ThreadId.make("thread-b"));
const WAV = encodeSpeechWav(new Float32Array(16_000).fill(0.1));

const makeSavedRecording = (idSuffix: string): ComposerFileAttachment => {
  const file = createComposerFileAttachment(recordingFile(WAV));
  return {
    ...file,
    id: `rec-${idSuffix}`,
    file: null,
    uploadedAttachmentId: `upload-${idSuffix}`,
    uploadEnvironmentId: ENV_ID,
  };
};

function fakeMicrophone() {
  const resources = new DisposableStack();
  let receive: ((event: { data: Float32Array | string }) => void) | null = null;
  resources.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        sampleRate = 16_000;
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const media = {
    getTracks: () => [{ stop: vi.fn(), addEventListener() {} }],
  } as unknown as MediaStream;
  resources.use(vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(media));
  return {
    feed: (data: Float32Array) => receive?.({ data }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

function captureToasts() {
  const resources = new DisposableStack();
  const entries: Array<{
    readonly id: string;
    readonly onRemove?: (() => void) | undefined;
    readonly onUndo?: (() => void) | undefined;
    closed: boolean;
  }> = [];
  let seq = 0;
  resources.use(
    vi.spyOn(toastManager, "add").mockImplementation((options) => {
      const id = `toast-${++seq}`;
      entries.push({
        id,
        onRemove: options.onRemove,
        onUndo: options.actionProps?.onClick as (() => void) | undefined,
        closed: false,
      });
      return id;
    }),
  );
  resources.use(
    vi.spyOn(toastManager, "close").mockImplementation((id?: string) => {
      const entry = entries.find((candidate) => candidate.id === id);
      if (entry && !entry.closed) {
        entry.closed = true;
        entry.onRemove?.();
      }
    }),
  );
  return {
    entries,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

function cleanDrafts(...targets: Array<typeof THREAD_A>) {
  return {
    [Symbol.dispose]() {
      for (const target of targets) {
        useComposerDraftStore.getState().clearComposerContent(target);
      }
    },
  };
}

function createRecordingHookBaseProps(
  target: typeof THREAD_A | ReturnType<typeof queuedRunEditDraftId>,
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>,
  pendingThreadImportsRef: React.RefObject<Map<string, number>>,
) {
  return {
    environmentId: ENV_ID,
    composerDraftTarget: target,
    attachmentDraftTarget: target,
    attachmentTargetKey: composerTargetKey(target),
    questionAttachmentTarget: null,
    pendingThreadImportsRef,
    composerEditorRef: editorRef,
    dictationDisabled: false,
    isSendBusy: false,
    composerSendHeld: false,
    freezesEditor: false,
    stageComposerAttachments: async () => ({ staged: 1 }),
  };
}

describe("voice recordings regressions", () => {
  it("1123: never discards a recording restored via Ctrl+Z or Undo when notices expire", async () => {
    using toasts = captureToasts();
    using _cleanup = cleanDrafts(THREAD_A);
    const saved = makeSavedRecording("saved-1");
    const discard = vi.fn();
    useComposerDraftStore.getState().addFiles(THREAD_A, [saved], { allowDuplicates: true });

    let triggerUndo!: ReturnType<typeof useRecordingUndo>;
    function Harness() {
      triggerUndo = useRecordingUndo({
        key: composerTargetKey(THREAD_A),
        environmentId: ENV_ID,
        restore: async (recording) => {
          if ("file" in recording) {
            useComposerDraftStore
              .getState()
              .addFiles(THREAD_A, [recording], { allowDuplicates: true });
          }
        },
      });
      return null;
    }

    await using _screen = await render(<Harness />);

    await act(async () => {
      triggerUndo(saved);
      useComposerDraftStore.getState().removeFile(THREAD_A, saved.id);
    });
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(1));
    const firstToast = toasts.entries[0]!;

    // Ctrl+Z restores the file -> first Undo notice closes without discarding.
    await act(async () => {
      useComposerDraftStore.getState().addFiles(THREAD_A, [saved], { allowDuplicates: true });
    });
    expect(firstToast.closed).toBe(true);

    // Removing again from preview offers a fresh notice with discard; Undo keeps the upload.
    await act(async () => {
      triggerUndo(saved, { discard });
      useComposerDraftStore.getState().removeFile(THREAD_A, saved.id);
    });
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(2));
    const secondToast = toasts.entries[1]!;

    await act(async () => {
      secondToast.onUndo?.();
    });
    await vi.waitFor(() => expect(secondToast.closed).toBe(true));
    expect(discard).not.toHaveBeenCalled();

    // Removing with discard, restoring via Ctrl+Z, and expiring the notice still never discards.
    await act(async () => {
      triggerUndo(saved, { discard });
      useComposerDraftStore.getState().removeFile(THREAD_A, saved.id);
    });
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(3));
    const thirdToast = toasts.entries[2]!;
    await act(async () => {
      useComposerDraftStore.getState().addFiles(THREAD_A, [saved], { allowDuplicates: true });
      toastManager.close(thirdToast.id);
    });
    expect(discard).not.toHaveBeenCalled();

    // Letting a non-restored notice expire runs discard once.
    await act(async () => {
      triggerUndo(saved, { discard });
      useComposerDraftStore.getState().removeFile(THREAD_A, saved.id);
    });
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(4));
    await act(async () => {
      toastManager.close(toasts.entries[3]!.id);
    });
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("1124: restores a removed recording in its original draft position on Undo", async () => {
    using toasts = captureToasts();
    using _cleanup = cleanDrafts(THREAD_A);
    const first = createComposerFileAttachment(recordingFile(WAV));
    const second = createComposerFileAttachment(recordingFile(WAV));
    const firstToken = formatInlineContextReference(fileContextReference(first));
    const secondToken = formatInlineContextReference(fileContextReference(second));
    useComposerDraftStore
      .getState()
      .addFiles(THREAD_A, [first, second], { allowDuplicates: true, appendReference: true });

    let recordings!: ReturnType<typeof useComposerVoiceRecordings>;
    function Harness() {
      const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
      const pendingThreadImportsRef = useRef(new Map<string, number>());
      const draft = useComposerDraftStore((state) => state.getComposerDraft(THREAD_A));
      recordings = useComposerVoiceRecordings({
        ...createRecordingHookBaseProps(THREAD_A, editorRef, pendingThreadImportsRef),
        composerFiles: draft?.files ?? [],
        composerContextRecords: composerContextRecordsFromDraft({
          terminalContexts: [],
          files: draft?.files ?? [],
        }),
        activeEditingQueuedAttachments: null,
        activeRemovedEditingQueuedAttachments: undefined,
        readComposerSnapshot: () => ({ value: draft?.prompt ?? "" }),
        countReservedAttachments: () => draft?.files.length ?? 0,
        addComposerFilesToDraft: (files, options) =>
          useComposerDraftStore.getState().addFiles(THREAD_A, files, options),
        setPrompt: (next) => useComposerDraftStore.getState().setPrompt(THREAD_A, next),
        onRemoveEditingQueuedAttachment: () => {},
        onRestoreEditingQueuedAttachment: undefined,
      });
      return null;
    }

    await using _screen = await render(<Harness />);
    await act(async () => {
      recordings.removeDraftRecording(first);
      useComposerDraftStore.getState().removeFile(THREAD_A, first.id);
    });
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(1));

    await act(async () => {
      toasts.entries[0]!.onUndo?.();
    });
    await vi.waitFor(() =>
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.files).toHaveLength(2),
    );
    const draftAfter = useComposerDraftStore.getState().getComposerDraft(THREAD_A)!;
    expect(draftAfter.files.map((file) => file.id)).toEqual([first.id, second.id]);
    expect(draftAfter.prompt).toBe(`${firstToken} ${secondToken} `);
  });

  it("1298: rejects a stored recording when a queued message edit is already at attachment capacity", async () => {
    using _cleanup = cleanDrafts(THREAD_A);
    const runId = RunId.make("run-queued-cap");
    const editTarget = queuedRunEditDraftId(THREAD_A, runId);
    const existingAttachments: ChatAttachment[] = Array.from(
      { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS },
      (_, index) => ({
        type: "file",
        id: `att-${index}`,
        name: `file-${index}.txt`,
        mimeType: "text/plain",
        sizeBytes: 128,
      }),
    );

    let editHandle!: ReturnType<typeof useQueuedRunEdit>;
    let recordingsHandle!: ReturnType<typeof useComposerVoiceRecordings>;

    function Harness() {
      const promptRef = useRef("");
      const composerRef = useRef(null);
      const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
      const pendingThreadImportsRef = useRef(new Map<string, number>());
      editHandle = useQueuedRunEdit({
        environmentId: ENV_ID,
        routeThreadRef: THREAD_A,
        currentRouteThreadKeyRef: { current: scopedThreadKey(THREAD_A) },
        threadDraftTarget: THREAD_A,
        activeThreadId: THREAD_A.threadId,
        serverProjection: {
          thread: {
            id: THREAD_A.threadId,
            modelSelection: { provider: "codex", model: "gpt-5", options: {} },
          } as never,
          runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("msg-1") } as never],
          messages: [
            {
              id: MessageId.make("msg-1"),
              text: "queued draft",
              attachments: existingAttachments,
            } as never,
          ],
        },
        openQuestionCount: 0,
        promptRef,
        composerRef,
      });
      recordingsHandle = useComposerVoiceRecordings({
        ...createRecordingHookBaseProps(editHandle.draftTarget, editorRef, pendingThreadImportsRef),
        composerFiles: [],
        composerContextRecords: new Map(),
        activeEditingQueuedAttachments: editHandle.editingAttachments,
        activeRemovedEditingQueuedAttachments: editHandle.removedEditingAttachments,
        readComposerSnapshot: () => ({ value: "" }),
        countReservedAttachments: () => editHandle.editingAttachments?.length ?? 0,
        addComposerFilesToDraft: () => ({ committedIds: [] }),
        setPrompt: () => {},
        onRemoveEditingQueuedAttachment: editHandle.removeEditingAttachment,
        onRestoreEditingQueuedAttachment: editHandle.restoreEditingAttachment,
      });
      return null;
    }

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Harness />
      </AppAtomRegistryProvider>,
    );
    await act(async () => {
      editHandle.beginEdit({
        runId,
        messageId: MessageId.make("msg-1"),
        text: "queued draft",
        attachments: existingAttachments,
      });
    });

    await expect(recordingsHandle.attachStoredAudio(WAV, null)).rejects.toBeInstanceOf(
      VoiceTranscriptionError,
    );
    const storedAfterReject = useComposerDraftStore.getState().getComposerDraft(editTarget);
    expect(storedAfterReject?.files ?? []).toHaveLength(0);
    expect(storedAfterReject?.prompt).toBe("queued draft");

    await act(async () => {
      editHandle.removeEditingAttachment("att-0");
    });
    await act(async () => {
      await recordingsHandle.attachStoredAudio(WAV, null);
    });
    const storedAfterRetry = useComposerDraftStore.getState().getComposerDraft(editTarget);
    expect(storedAfterRetry?.files).toHaveLength(1);
    expect(storedAfterRetry?.prompt).toContain("queued draft");

    await act(async () => {
      editHandle.cancelEdit();
    });
  });

  it("1300: waits for an active citation recording before dispatching main Send", async () => {
    using mic = fakeMicrophone();
    using _cleanup = cleanDrafts(THREAD_A, THREAD_B);
    localStorage.setItem("t3code:voice-raw-audio:v1", "true");
    using _rawAudioFlag = {
      [Symbol.dispose]() {
        localStorage.removeItem("t3code:voice-raw-audio:v1");
      },
    };
    const threadAKey = composerTargetKey(THREAD_A);
    const citation = {
      version: 1 as const,
      environmentId: ENV_ID,
      threadId: THREAD_A.threadId,
      messageId: MessageId.make("source"),
      text: "hello",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    };
    const cite = serializeAssistantCitation(citation);
    const occurrence = findAssistantCitationOccurrence(cite, 0, citation)!;
    useComposerDraftStore.getState().setPrompt(THREAD_A, cite);

    let sessionHandle: VoiceInputSession | null = null;
    let citationVoiceHandle!: ReturnType<typeof useCitationVoiceSubmission>;
    const sentSnapshots: Array<{ prompt: string; fileIds: string[] }> = [];

    function Harness({ scope }: { readonly scope: string }) {
      const retained = useRetainedVoiceInputSession({
        prepared: null,
        grantId: null,
        rawAudio: true,
      });
      sessionHandle = retained.session;
      citationVoiceHandle = useCitationVoiceSubmission(scope);
      return null;
    }

    await using screen = await render(<Harness scope={threadAKey} />);
    await vi.waitFor(() => expect(sessionHandle).not.toBeNull());

    const citationOwnerKey = JSON.stringify(["citation", threadAKey, occurrence.baseHref, 0]);
    await act(async () => {
      await sessionHandle!.start({
        ownerKey: citationOwnerKey,
        label: "Thread A",
        persistent: true,
        open: null,
        attachRecording: async (wav) => {
          const file = createComposerFileAttachment(recordingFile(wav));
          const store = useComposerDraftStore.getState();
          store.addFiles(THREAD_A, [file], { allowDuplicates: true, appendReference: false });
          const draft = store.getComposerDraft(THREAD_A)!;
          const offset = assistantCitationRecordingOffset(
            draft.prompt,
            occurrence,
            composerContextRecordsFromDraft({ terminalContexts: [], files: draft.files }),
          );
          expect(offset).not.toBeNull();
          store.setPrompt(
            THREAD_A,
            `${draft.prompt.slice(0, offset!)} ${formatInlineContextReference(fileContextReference(file))} ${draft.prompt.slice(offset!)}`,
          );
        },
        readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
        commitDraft: () => {},
        readContext: () => ({
          environmentId: ENV_ID,
          projectName: null,
          projectWords: [],
          clientSettings: DEFAULT_CLIENT_SETTINGS,
          cleanup: false,
          cleanupPrepared: null,
          partialText: false,
        }),
      });
      mic.feed(new Float32Array(16_000).fill(0.15));
    });
    expect(sessionHandle!.state.phase).toBe("recording");

    // Switch to Thread B and back to Thread A while recording stays active.
    await screen.rerender(<Harness scope={composerTargetKey(THREAD_B)} />);
    expect(citationVoiceHandle.active).toBe(false);
    await screen.rerender(<Harness scope={threadAKey} />);
    expect(citationVoiceHandle.active).toBe(true);

    // Main Send waits for the citation recording to attach instead of sending immediately.
    await act(async () => {
      const queued = citationVoiceHandle.submitAfter(() => {
        const latest = useComposerDraftStore.getState().getComposerDraft(THREAD_A)!;
        sentSnapshots.push({
          prompt: latest.prompt,
          fileIds: latest.files.map((file) => file.id),
        });
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
      });
      expect(queued).toBe(true);
    });

    await vi.waitFor(() => expect(sentSnapshots).toHaveLength(1));
    expect(sentSnapshots[0]!.fileIds).toHaveLength(1);
    expect(sentSnapshots[0]!.prompt).toContain(cite);
    expect(sentSnapshots[0]!.prompt).toContain(`file_${sentSnapshots[0]!.fileIds[0]!}`);
  });

  it("1301: inserts sequential recordings after a bold citation in order", async () => {
    using _cleanup = cleanDrafts(THREAD_A);
    const citation = {
      version: 1 as const,
      environmentId: ENV_ID,
      threadId: THREAD_A.threadId,
      messageId: MessageId.make("source"),
      text: "hello",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    };
    const cite = serializeAssistantCitation(citation);
    const initialPrompt = `**${cite}**`;
    const occurrence = findAssistantCitationOccurrence(initialPrompt, 2, citation)!;
    useComposerDraftStore.getState().setPrompt(THREAD_A, initialPrompt);

    const editorRef = createRef<ComposerPromptEditorHandle>();
    function Harness() {
      const draft = useComposerDraftStore((state) => state.getComposerDraft(THREAD_A));
      const files = draft?.files ?? [];
      return (
        <ComposerContextActionsContext
          value={{
            environmentId: ENV_ID,
            expandImage: () => {},
            expandVideo: () => {},
            openFile: () => {},
            openMention: () => {},
            openPullRequest: () => {},
          }}
        >
          <ComposerPromptEditorTiptap
            draftKey={composerTargetKey(THREAD_A)}
            editorRef={editorRef}
            value={draft?.prompt ?? ""}
            cursor={0}
            contextRecords={composerContextRecordsFromDraft({ terminalContexts: [], files })}
            skills={[]}
            disabled={false}
            placeholder=""
            onChange={(next) => useComposerDraftStore.getState().setPrompt(THREAD_A, next)}
            onPaste={() => {}}
          />
        </ComposerContextActionsContext>
      );
    }

    await using _screen = await render(<Harness />);
    const clip1 = createComposerFileAttachment(recordingFile(WAV));
    const clip2 = createComposerFileAttachment(recordingFile(WAV));

    for (const clip of [clip1, clip2]) {
      await act(async () => {
        const currentFiles =
          useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.files ?? [];
        const offset = assistantCitationRecordingOffset(
          editorRef.current!.readSnapshot().value,
          occurrence,
          composerContextRecordsFromDraft({ terminalContexts: [], files: currentFiles }),
        )!;
        useComposerDraftStore
          .getState()
          .addFiles(THREAD_A, [clip], { allowDuplicates: true, appendReference: false });
        expect(
          editorRef
            .current!.captureAttachmentInsertion(offset)!
            .insert([fileContextReference(clip)]),
        ).toBe(true);
      });
    }

    const token1 = formatInlineContextReference(fileContextReference(clip1));
    const token2 = formatInlineContextReference(fileContextReference(clip2));
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.prompt).toBe(
      `**${cite}** ${token1} ${token2} `,
    );
  });
});
