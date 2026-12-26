import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { ChatCanvasContext } from "../../components/chat/ChatCanvasContext";
import { resolveChatCanvasLayout } from "../../components/chat/chatCanvasLayout";
import { ThreadDetailsPanel } from "../../components/chat/ThreadDetailsPanel";
import { PopoverCreateHandle } from "../../components/ui/popover";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";

const CONTAINER = { width: 1200, height: 800 };
const PLACEMENT = { x: 908, y: 0, right: 12, width: 280, height: 600 } as const;

export function createThreadDetailsFixture(options?: {
  readonly threadDetailsItems?: Record<string, boolean>;
  readonly resetFullRightPanel?: boolean;
}) {
  const resetRightPanel = () => {
    useRightPanelStore.setState(
      options?.resetFullRightPanel
        ? {
            byThreadKey: {},
            threadPanelVisibilityByThreadKey: {},
            userActionRevisionByThreadKey: {},
          }
        : { threadPanelVisibilityByThreadKey: {} },
    );
  };
  resetRightPanel();
  __resetClientSettingsPersistenceForTests();
  if (options?.threadDetailsItems) {
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: options.threadDetailsItems,
    });
  }
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      __resetClientSettingsPersistenceForTests();
      if (options?.resetFullRightPanel) resetRightPanel();
      anchor.remove();
    },
  };
}

export function ThreadDetailsPanelHarness({
  fixture,
  threadRef,
  projectId,
  activeProjectName,
  gitCwd,
  workspaceMutationId = null,
}: {
  readonly fixture: ReturnType<typeof createThreadDetailsFixture>;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly activeProjectName: string;
  readonly gitCwd: string | null;
  readonly workspaceMutationId?: string | null;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container: CONTAINER,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container: CONTAINER, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: PLACEMENT,
        detailsCardPlacement: PLACEMENT,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={projectId}
        composerDraftTarget={threadRef}
        worktreePath={gitCwd}
        isServerThread
        activeProjectName={activeProjectName}
        activeProjectScripts={[]}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={gitCwd}
        workspaceMutationId={workspaceMutationId}
        isGitRepo={false}
        offersWorkspaceModes={false}
        envLocked
        availableEnvironments={[]}
        onEnvModeChange={noop}
        envMode="local"
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}
