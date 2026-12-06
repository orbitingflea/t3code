import type { EditorId, EnvironmentId, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { use, useRef, useState } from "react";
import { ChevronDownIcon, SquareArrowOutUpRightIcon } from "lucide-react";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "~/components/chat/OpenInPickerShortcut";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { type EditorIconOption, editorIconOptions } from "~/components/editorIcons";
import { Group, GroupSeparator } from "~/components/ui/group";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { editorLabelForPlatform } from "~/editorLabels";
import { usePreferredEditor } from "~/editorPreferences";
import type { MessageResolver } from "~/i18n/messages";
import { shortcutLabelForCommand } from "~/keybindings";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { type RemoteOpenState, useRemoteCapableEditors, useRemoteOpenHint } from "~/remoteOpen";
import { useEnvironment } from "~/state/environments";

import {
  RemoteOpenSshMenuItem,
  RemoteOpenSshTouchControl,
  RemoteOpenSshWebMenuItem,
} from "./RemoteOpenSshMenuItem";
import { useRemoteOpenSshFlow } from "./useRemoteOpenSshFlow";

type OpenInOption = EditorIconOption & { label: string };

const resolveOpenInOptions = (
  platform: string,
  availableEditors: ReadonlyArray<EditorId>,
  resolve: MessageResolver,
): ReadonlyArray<OpenInOption> => {
  const availableEditorSet = new Set(availableEditors);
  return editorIconOptions(platform)
    .filter((option) => availableEditorSet.has(option.value))
    .map((option) => ({
      ...option,
      label: editorLabelForPlatform(option.value, platform, resolve),
    }));
};

function getOpenInIconClass(kind: OpenInOption["kind"]) {
  return cn(kind === "brand" ? "text-foreground opacity-100" : "text-muted-foreground");
}

interface RemoteOpenInPickerProps {
  readonly environmentId: EnvironmentId;
  readonly remote: Exclude<RemoteOpenState, { readonly mode: "local-exec" }>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly openInCwd: string | null;
  readonly openInCwdIsFile?: boolean;
  readonly presentation?: "toolbar" | "menu";
  readonly compact?: boolean;
  readonly enableShortcut?: boolean;
  readonly displayMode?: "toolbar" | "panel";
}

export function RemoteOpenInPicker({
  environmentId,
  remote,
  keybindings,
  openInCwd,
  openInCwdIsFile = false,
  presentation = "toolbar",
  compact = false,
  enableShortcut = true,
  displayMode = "toolbar",
}: RemoteOpenInPickerProps) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
  const canOpenEditor = remote.mode !== "remote-unavailable";
  const [menuOpen, setMenuOpen] = useState(false);
  const remoteCapableEditors = useRemoteCapableEditors();
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(remoteCapableEditors);
  const remoteSsh = useRemoteOpenSshFlow({
    environmentId,
    remote,
    openInCwd,
    openInCwdIsFile,
    preferredEditor,
    setPreferredEditor,
    markRemoteHintSeen,
  });

  const openFavoriteEditorShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "editor.openFavorite",
  );

  const backgroundThread = use(BackgroundThreadContext);
  if (remoteSsh.isTouchWebOnly) {
    return (
      <>
        <RemoteOpenSshTouchControl
          presentation={presentation}
          isPanel={isPanel}
          compact={compact}
          disabled={!openInCwd}
          markFavoriteShortcut={enableShortcut && !backgroundThread}
          onOpenWeb={() => remoteSsh.openWebEditor(false)}
        />
        {remoteSsh.dialogNode}
      </>
    );
  }

  const options = resolveOpenInOptions(navigator.platform, remoteCapableEditors, messages);
  const desktopPrimaryOption = options.find(({ value }) => value === preferredEditor) ?? null;
  const primaryOption = remoteSsh.webEditorSelected
    ? { Icon: remoteSsh.webPrimaryIcon, kind: "brand" as const, label: remoteSsh.webEditorLabel }
    : desktopPrimaryOption;
  const primaryLabel = remoteSsh.webEditorSelected
    ? isPanel
      ? remoteSsh.openInWebLabel
      : remoteSsh.webEditorLabel
    : isPanel
      ? primaryOption
        ? gt`Open in ${{ editor: primaryOption.label }}`
        : gt`Open in editor`
      : gt({ context: "verb, opens the project in the preferred editor" })`Open`;

  const unavailableReason = remoteSsh.webVscodeAvailable
    ? null
    : remote.mode === "remote-unavailable"
      ? environmentLabel !== null
        ? gt`No SSH route to ${{ environment: environmentLabel }}`
        : gt`No SSH route to this machine`
      : remote.mode === "remote-links" && options.length === 0
        ? environmentLabel !== null
          ? gt`Open from a computer to edit on ${{ environment: environmentLabel }}`
          : gt`Open from a computer to edit on this machine`
        : null;

  const editorItems = (
    <>
      {unavailableReason !== null ? (
        <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
          {unavailableReason}
        </MenuItem>
      ) : (
        <>
          {options.length === 0 && !remoteSsh.webVscodeAvailable && (
            <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
              <T>No installed editors found</T>
            </MenuItem>
          )}
          {options.map(({ label, Icon, value, kind }) => (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              disabled={!openInCwd || !canOpenEditor}
              key={value}
              onClick={() => {
                void remoteSsh.handleRemoteEditorSelect(value);
              }}
            >
              <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
              <MenuItemLabel>{label}</MenuItemLabel>
              {!remoteSsh.webEditorSelected &&
                value === preferredEditor &&
                openFavoriteEditorShortcutLabel && (
                  <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
                )}
            </MenuItem>
          ))}
          <RemoteOpenSshWebMenuItem
            density={presentation === "menu" ? "touch" : "default"}
            disabled={!openInCwd}
            selected={remoteSsh.webEditorSelected}
            visible={remoteSsh.webVscodeAvailable}
            onSelect={() => remoteSsh.openWebEditor(true)}
          />
          {remote.mode === "remote-links" && !remoteHintSeen && !remoteSsh.identitiesSupported && (
            <MenuItem density={presentation === "menu" ? "touch" : "default"} disabled>
              {environmentLabel !== null
                ? gt`Opens over SSH. Needs your key on ${{ environment: environmentLabel }}`
                : gt`Opens over SSH. Needs your key on this machine`}
            </MenuItem>
          )}
        </>
      )}
      <RemoteOpenSshMenuItem
        remote={remote}
        hasEditors={remoteCapableEditors.length > 0}
        density={presentation === "menu" ? "touch" : "default"}
        onManageKeys={remoteSsh.openManageKeys}
      />
    </>
  );

  if (presentation === "menu") {
    return (
      <>
        {primaryOption && (
          <MenuItem
            density="touch"
            disabled={remoteSsh.webEditorSelected ? !openInCwd : !openInCwd || !canOpenEditor}
            onClick={() => remoteSsh.handleRemotePrimaryClick()}
          >
            <primaryOption.Icon className={cn("size-4", getOpenInIconClass(primaryOption.kind))} />
            <MenuItemLabel>
              {remoteSsh.webEditorSelected ? (
                remoteSsh.openInWebLabel
              ) : (
                <T>
                  Open in <Var>{primaryOption.label}</Var>
                </T>
              )}
            </MenuItemLabel>
            {openFavoriteEditorShortcutLabel && (
              <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
            )}
          </MenuItem>
        )}
        <MenuSub>
          <MenuSubTrigger density="touch">
            <SquareArrowOutUpRightIcon className="size-4" />
            <MenuItemLabel>
              <T>Open in…</T>
            </MenuItemLabel>
          </MenuSubTrigger>
          <MenuSubPopup>{editorItems}</MenuSubPopup>
        </MenuSub>
        {remoteSsh.dialogNode}
      </>
    );
  }

  const primaryControlLabel = compact ? gt`Open file in preferred editor` : primaryLabel;
  const primaryControl = (
    <ThreadDetailsControl
      aria-label={primaryControlLabel}
      data-toolbar-control=""
      size={isPanel ? "sm" : "xs"}
      variant={isPanel ? "ghost" : "outline"}
      part="primary"
      panel={isPanel}
      disabled={
        remoteSsh.webEditorSelected ? !openInCwd : !preferredEditor || !openInCwd || !canOpenEditor
      }
      {...(enableShortcut && !backgroundThread ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={() => {
        const label = remoteSsh.webEditorSelected
          ? remoteSsh.webEditorLabel
          : preferredEditor
            ? editorLabelForPlatform(preferredEditor, navigator.platform)
            : "";
        void remoteSsh.handleRemotePrimaryClick().then((opened) => {
          if (opened && label) announce(gt`Opened in ${{ editor: label }}`);
        });
      }}
    >
      {primaryOption?.Icon ? (
        <primaryOption.Icon
          aria-hidden="true"
          className={cn(
            isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5",
            getOpenInIconClass(primaryOption.kind),
          )}
        />
      ) : isPanel ? (
        <SquareArrowOutUpRightIcon aria-hidden="true" className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      ) : null}
      <span
        className={cn(
          compact
            ? "sr-only"
            : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {primaryLabel}
      </span>
    </ThreadDetailsControl>
  );

  return (
    <ActionGroup
      aria-label={gt`Open in editor`}
      role="group"
      {...(isPanel
        ? { className: THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS, ref: panelAnchorRef }
        : {})}
    >
      <SharedTooltipTrigger render={primaryControl} label={primaryControlLabel} />
      {isPanel ? (
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      ) : (
        <GroupSeparator {...(!compact ? { className: "hidden @3xl/header-actions:block" } : {})} />
      )}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <ThreadDetailsControl
                  aria-label={gt`Choose editor`}
                  data-toolbar-control=""
                  size={isPanel ? "sm" : "icon-xs"}
                  variant={isPanel ? "ghost" : "outline"}
                  part="secondary"
                  panel={isPanel}
                />
              }
            />
          }
          label={
            <>
              <T>Choose editor</T>
            </>
          }
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
          />
        </SharedTooltipTrigger>
        <MenuPopup
          align="end"
          {...(isPanel ? { anchor: panelAnchorRef } : {})}
          className={isPanel ? "w-(--anchor-width)" : undefined}
        >
          {editorItems}
        </MenuPopup>
      </Menu>
      {remoteSsh.dialogNode}
    </ActionGroup>
  );
}
