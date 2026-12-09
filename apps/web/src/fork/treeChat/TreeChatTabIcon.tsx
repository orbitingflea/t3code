import { EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { GitBranch } from "lucide-react";

import { useRightPanelPane } from "../rightPanelSplit/tabStrip";
import { useTreeChatOfferedFor } from "./treeChatCapabilityRead";
import { useTreeChatSnapshot } from "./treeChatState";
import { hasUnseenAssistantNodes, useTreeChatSeenState } from "./treeChatUnread";

const FALLBACK_ENV_ID = EnvironmentId.make("__none__");

export function TreeChatTabIcon(props: {
  readonly threadRef?: ScopedThreadRef | null | undefined;
}) {
  const pane = useRightPanelPane();
  const parsedScope = props.threadRef ?? pane?.threadRef ?? null;
  const offered = useTreeChatOfferedFor(parsedScope);
  const result = useTreeChatSnapshot(parsedScope, offered);
  const [seen] = useTreeChatSeenState(parsedScope?.environmentId ?? FALLBACK_ENV_ID);
  const snapshot = offered ? AsyncResult.getOrElse(result, () => null) : null;
  const hasUnread =
    parsedScope !== null &&
    snapshot !== null &&
    hasUnseenAssistantNodes(seen, parsedScope.threadId, snapshot.nodes);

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
