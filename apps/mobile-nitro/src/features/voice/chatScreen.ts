import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";
import { useRootContext } from "nitro-ui-renderer";
import type { View } from "nitro-ui-renderer/hybrids";
import { useEffect } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState } from "../../platform/deviceSignals.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import {
  describeChatScreen,
  isRowAttachedToWindow,
  resolveMessageTextSegments,
} from "./chatScreen.logic.ts";

interface Chat {
  readonly ref: ScopedThreadRef;
  readonly root: ReturnType<typeof useRootContext>;
  readonly readLastMessageKey: () => string | undefined;
}

interface ShownMessage {
  readonly threadKey: string;
  readonly key: string;
  readonly readMarkdown: () => string;
}

interface ShownMessageText {
  readonly readMarkdown?: (() => string) | undefined;
}

const focusedChats = new Set<Chat>();
const messages = new Map<View, ShownMessage>();
const textViews = new Map<string, Map<View, ShownMessageText>>();
const composers = new Map<string, View>();

const messageTextKey = (threadKey: string, key: string) => `${threadKey}\0${key}`;

/** Lets live voice see this chat while its screen is the one the user looks at. */
export function useChatOnScreen(
  ref: ScopedThreadRef,
  readLastMessageKey: () => string | undefined,
): void {
  const root = useRootContext();
  const isFocused = useIsFocused();
  useEffect(() => {
    if (!isFocused) return;
    const chat = { ref, root, readLastMessageKey };
    focusedChats.add(chat);
    return () => void focusedChats.delete(chat);
  }, [isFocused, ref, root, readLastMessageKey]);
}

export function registerShownMessage(view: View, message: ShownMessage): () => void {
  messages.set(view, message);
  return () => void messages.delete(view);
}

export function registerShownMessageText(
  view: View,
  threadKey: string,
  key: string,
  readMarkdown?: () => string,
): () => void {
  const mapKey = messageTextKey(threadKey, key);
  let views = textViews.get(mapKey);
  if (views === undefined) {
    views = new Map();
    textViews.set(mapKey, views);
  }
  const entry: ShownMessageText = { readMarkdown };
  views.set(view, entry);
  return () => {
    const current = textViews.get(mapKey);
    if (current?.get(view) !== entry) return;
    current.delete(view);
    if (current.size === 0) textViews.delete(mapKey);
  };
}

export function registerChatComposer(threadKey: string, view: View): () => void {
  composers.set(threadKey, view);
  return () => {
    if (composers.get(threadKey) === view) composers.delete(threadKey);
  };
}

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 } as const;

function readChat({ ref, root, readLastMessageKey }: Chat): LiveVoiceScreen {
  const threadKey = scopedThreadKey(ref);
  const screen = root.view.getFrameInWindow();
  const top = screen.y + root.view.safeAreaInsets.top;
  const composer = composers.get(threadKey)?.getFrameInWindow();
  const rows = [...messages].flatMap(([view, message]) => {
    if (message.threadKey !== threadKey) return [];
    const rowFrame = view.getFrameInWindow();
    if (
      !isRowAttachedToWindow({
        screenX: screen.x,
        rowFrame,
        safeAreaInsets: rowFrame.y === 0 ? view.safeAreaInsets : ZERO_INSETS,
      })
    ) {
      return [];
    }
    const registeredTexts = textViews.get(messageTextKey(threadKey, message.key));
    const textSegments =
      registeredTexts === undefined
        ? []
        : resolveMessageTextSegments(
            rowFrame,
            [...registeredTexts].map(([textView, entry]) => ({
              frame: textView.getFrameInWindow(),
              readMarkdown: entry.readMarkdown ?? message.readMarkdown,
            })),
          );
    return [
      {
        ...message,
        top: rowFrame.y,
        bottom: rowFrame.y + rowFrame.height,
        textSegments,
      },
    ];
  });
  return describeChatScreen({
    // The screen's top inset includes its navigation bar.
    top,
    bottom: composer?.y ?? screen.y + screen.height,
    lastKey: readLastMessageKey(),
    rows,
  });
}

/** What the chat shows now, preferring the thread that the user speaks to. */
export function readChatScreen(target: ScopedThreadRef): LiveVoiceScreen {
  if (currentAppState() === "background") return { shows: "nothing" };
  // Another machine's chats are not this agent's business.
  const chats = [...focusedChats].filter(({ ref }) => ref.environmentId === target.environmentId);
  const chat = chats.find(({ ref }) => ref.threadId === target.threadId);
  if (chat) return readChat(chat);
  const other = chats[0];
  const title =
    other && appAtomRegistry.get(environmentThreadShells.threadShellAtom(other.ref))?.title;
  return other && title ? { ...readChat(other), otherThread: title } : { shows: "nothing" };
}
