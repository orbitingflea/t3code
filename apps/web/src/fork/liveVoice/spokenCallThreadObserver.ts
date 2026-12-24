import {
  SpokenCallSentenceExtractor,
  type SpokenCallAssistantItem,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";

export interface SpokenCallThreadObserver {
  readonly suppressActive: () => void;
  readonly dispose: () => void;
}

function readAssistantItems(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<SpokenCallAssistantItem> {
  const rows = appAtomRegistry.get(
    environmentThreadDetails.visibleTurnItemsAtom({ environmentId, threadId }),
  );
  const items: SpokenCallAssistantItem[] = [];
  let latestUserMessageId = "";
  for (const row of rows) {
    if (row.item.type === "user_message") {
      latestUserMessageId = String(row.item.id);
      continue;
    }
    if (row.item.type !== "assistant_message") continue;
    const runId = row.item.runId ? String(row.item.runId) : "";
    const turnKey = latestUserMessageId || runId ? `${latestUserMessageId}:${runId}` : undefined;
    items.push({
      id: String(row.item.id),
      text: row.item.text,
      completed: !row.item.streaming && row.item.status !== "running",
      ...(turnKey !== undefined ? { turnKey } : {}),
    });
  }
  return items;
}

/**
 * Observes assistant messages on a single bound thread and streams completed sentences to `onSentences`.
 * Subscribing to `stateAtom` and `visibleTurnItemsAtom` keeps the bound thread's live stream active
 * even when the user switches to another thread or window.
 */
export function observeBoundThreadAssistantSpeech(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isLocalDraft?: boolean | undefined;
  readonly onSentences: (sentences: ReadonlyArray<string>) => void;
}): SpokenCallThreadObserver {
  const extractor = new SpokenCallSentenceExtractor();
  const threadRef = { environmentId: input.environmentId, threadId: input.threadId };
  const stateAtom = environmentThreadDetails.stateAtom(threadRef);
  const itemsAtom = environmentThreadDetails.visibleTurnItemsAtom(threadRef);

  let seeded = input.isLocalDraft === true;
  let disposed = false;

  const sync = () => {
    if (disposed) return;
    const state = appAtomRegistry.get(stateAtom);
    if (!seeded) {
      if (Option.isNone(state.data)) {
        return;
      }
      seeded = true;
      extractor.seedExisting(readAssistantItems(input.environmentId, input.threadId));
      return;
    }
    const items = readAssistantItems(input.environmentId, input.threadId);
    const next = extractor.pushItems(items);
    if (next.length > 0) {
      input.onSentences(next.map((sentence) => sentence.text));
    }
  };

  const unsubState = appAtomRegistry.subscribe(stateAtom, sync, { immediate: true });
  const unsubItems = appAtomRegistry.subscribe(itemsAtom, sync, { immediate: false });

  return {
    suppressActive: () => {
      extractor.suppressActive();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubItems();
      unsubState();
      extractor.reset();
    },
  };
}
