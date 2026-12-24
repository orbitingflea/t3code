import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { GitBranch } from "lucide-react";
import { useEffect } from "react";

import { useRightPanelPane } from "../rightPanelSplit/tabStrip";
import { useTreeChatOfferedFor } from "./treeChatCapabilityRead";
import { useTreeChatSnapshot } from "./treeChatState";
import {
  hasUnreadTreeChatNodes,
  isTreeChatThreadInitialized,
  reconcileTreeChatSeenState,
  useTreeChatSeenState,
} from "./treeChatUnread";

const FALLBACK_ENV_ID = EnvironmentId.make("__none__");

export function TreeChatTabIcon(props: {
  readonly threadRef?: ScopedThreadRef | null | undefined;
}) {
  const pane = useRightPanelPane();
  const parsedScope = props.threadRef ?? pane?.threadRef ?? null;
  const offered = useTreeChatOfferedFor(parsedScope);
  const result = useTreeChatSnapshot(parsedScope, offered);
  const [seen, setSeen] = useTreeChatSeenState(parsedScope?.environmentId ?? FALLBACK_ENV_ID);
  const snapshot = offered ? AsyncResult.getOrElse(result, () => null) : null;

  // Seed baseline on first snapshot even while TreeChatPanel is unmounted so subsequent
  // assistant replies light up the tab dot on previously unvisited threads.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- seeds browser-local unread baseline on first loaded snapshot while panel is unmounted
  useEffect(() => {
    if (parsedScope === null || snapshot === null) return;
    if (isTreeChatThreadInitialized(seen, parsedScope.threadId)) return;
    setSeen((prev) =>
      reconcileTreeChatSeenState(prev, parsedScope.threadId, snapshot.latestSeq, false),
    );
  }, [parsedScope, snapshot, seen, setSeen]);

  const hasUnread =
    parsedScope !== null &&
    snapshot !== null &&
    hasUnreadTreeChatNodes(seen, parsedScope.threadId, snapshot.nodes);

  return (
    <>
      <GitBranch className="size-3 shrink-0" />
      {hasUnread ? (
        <>
          <span
            data-slot="tree-chat-tab-unread"
            className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-success"
            aria-hidden
          />
          <span className="sr-only">New tree reply</span>
        </>
      ) : null}
    </>
  );
}
