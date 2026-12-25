import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { composerContextRecordsFromDraft } from "../components/composerContextPresentation";
import { findAssistantCitationOccurrence } from "../components/chat/assistantCitationCommentDismissal";
import { createComposerFileAttachment } from "../components/chat/composerAttachmentFiles";
import { recordingFile } from "../components/files/voiceWaveform";
import { useComposerDraftStore } from "../composerDraftStore";
import { fileContextReference } from "../lib/composerContextRecords";
import {
  captureRecordingRemovalPlacement,
  restoreDraftFileOrder,
  restoreRecordingReferenceInPrompt,
} from "./cancelledVoice";
import { assistantCitationRecordingOffset } from "./voiceRecordings";

const makeRecordingAttachment = (labelSuffix: number) => {
  const wav = encodeSpeechWav(new Float32Array(16_000).fill(0.1));
  const base = recordingFile(wav);
  const file = new File([base], `recording-${1700000000000 + labelSuffix}.wav`, {
    type: base.type,
  });
  return createComposerFileAttachment(file);
};

describe("assistantCitationRecordingOffset", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "retry loop",
    start: 0,
    end: 10,
    prefix: "",
    suffix: "",
  };

  it("places recordings after plain and styled citations without stopping at closing formatting markers", () => {
    const firstFile = makeRecordingAttachment(1);
    const secondFile = makeRecordingAttachment(2);
    const notesFile = createComposerFileAttachment(
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    );
    const files = [firstFile, secondFile, notesFile];
    const [first, second, notes] = files.map((file) =>
      formatInlineContextReference(fileContextReference(file)),
    );
    const cite = serializeAssistantCitation(citation);
    const occurrence = findAssistantCitationOccurrence(cite, 0, citation)!;
    const records = composerContextRecordsFromDraft({ terminalContexts: [], files });
    const placed = (prompt: string) => {
      const offset = assistantCitationRecordingOffset(prompt, occurrence, records);
      return offset === null ? null : prompt.slice(0, offset);
    };

    expect(placed(`${cite} ${first} ${second} ${notes} `)).toBe(`${cite} ${first} ${second}`);
    expect(placed(`${cite} ${notes} ${first} `)).toBe(cite);
    expect(placed(`${first} ${cite} then ${second} `)).toBe(`${first} ${cite}`);
    expect(placed(`${first} `)).toBeNull();

    expect(placed(`**${cite}**`)).toBe(`**${cite}**`);
    expect(placed(`**${cite}** ${first} ${second} ${notes} `)).toBe(
      `**${cite}** ${first} ${second}`,
    );
    expect(placed(`*${cite}* ${first} `)).toBe(`*${cite}* ${first}`);
    expect(placed(`***${cite}*** ${first} `)).toBe(`***${cite}*** ${first}`);
    expect(placed(`~~${cite}~~ ${first} `)).toBe(`~~${cite}~~ ${first}`);
    expect(placed(`**~~${cite}~~** ${first} `)).toBe(`**~~${cite}~~** ${first}`);
    expect(placed(`**${cite}***italic*`)).toBe(`**${cite}**`);
    expect(placed(`${cite}**bold**`)).toBe(cite);
    expect(placed(`**${cite} ${first}** ${second} `)).toBe(`**${cite} ${first}** ${second}`);
    expect(placed(`***${cite}* still bold**`)).toBe(`***${cite}*`);
  });
});

describe("recording removal placement and restoration", () => {
  const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

  beforeEach(() => {
    useComposerDraftStore.getState().clearComposerContent(target);
  });

  it("restores a removed recording in its original prompt and file order", () => {
    const first = makeRecordingAttachment(1);
    const second = makeRecordingAttachment(2);
    const firstRef = fileContextReference(first);
    const secondRef = fileContextReference(second);
    const firstToken = formatInlineContextReference(firstRef);
    const secondToken = formatInlineContextReference(secondRef);
    const store = useComposerDraftStore.getState();

    store.addFiles(target, [first, second], { allowDuplicates: true, appendReference: true });
    const promptBefore = useComposerDraftStore.getState().getComposerDraft(target)!.prompt;
    const filesBefore = useComposerDraftStore.getState().getComposerDraft(target)!.files;
    expect(promptBefore).toBe(`${firstToken} ${secondToken} `);

    const placement = captureRecordingRemovalPlacement({
      prompt: promptBefore,
      contextIds: [firstRef.contextId],
      files: filesBefore,
      fileId: first.id,
    });
    store.removeFile(target, first.id);
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(target)!
        .files.map((f) => f.id),
    ).toEqual([second.id]);

    store.addFiles(target, [first], { allowDuplicates: true, appendReference: false });
    restoreDraftFileOrder(target, first.id, placement);
    const currentPrompt = useComposerDraftStore.getState().getComposerDraft(target)!.prompt;
    const restoredPrompt = restoreRecordingReferenceInPrompt(currentPrompt, firstRef, placement);
    store.setPrompt(target, restoredPrompt);

    const draftAfter = useComposerDraftStore.getState().getComposerDraft(target)!;
    expect(draftAfter.files.map((f) => f.id)).toEqual([first.id, second.id]);
    expect(draftAfter.prompt).toBe(`${firstToken} ${secondToken} `);
  });

  it("restores both recordings in order regardless of undo order and without splitting tokens", () => {
    const first = makeRecordingAttachment(1);
    const second = makeRecordingAttachment(2);
    const firstRef = fileContextReference(first);
    const secondRef = fileContextReference(second);
    const firstToken = formatInlineContextReference(firstRef);
    const secondToken = formatInlineContextReference(secondRef);
    const initial = `Note ${firstToken} ${secondToken}`;

    const firstPlacement = captureRecordingRemovalPlacement({
      prompt: initial,
      contextIds: [firstRef.contextId],
    });
    const afterFirst = `Note ${secondToken}`;
    const secondPlacement = captureRecordingRemovalPlacement({
      prompt: afterFirst,
      contextIds: [secondRef.contextId],
    });

    const restoredSecondFirst = restoreRecordingReferenceInPrompt(
      "Note",
      secondRef,
      secondPlacement,
    );
    const restoredBoth = restoreRecordingReferenceInPrompt(
      restoredSecondFirst,
      firstRef,
      firstPlacement,
    );
    expect(restoredBoth.indexOf(firstToken)).toBeGreaterThan(-1);
    expect(restoredBoth.indexOf(firstToken)).toBeLessThan(restoredBoth.indexOf(secondToken));

    const edited = `Extra text before ${secondToken}`;
    const restoredAfterEdit = restoreRecordingReferenceInPrompt(edited, firstRef, firstPlacement);
    expect(restoredAfterEdit).toBe(`Extra text before ${firstToken} ${secondToken}`);
  });
});
