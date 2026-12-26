import { formatRemoteOpenSshTarget } from "@t3tools/contracts/fork/remoteOpenSshTarget";
import { useRouter } from "@tanstack/react-router";
import { CheckIcon, KeyRoundIcon, Settings2Icon } from "lucide-react";
import type { ComponentType } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "~/components/chat/OpenInPickerShortcut";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { VisualStudioCode } from "~/components/Icons";
import { MenuItem, MenuItemLabel, MenuSeparator } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { RemoteOpenState } from "~/remoteOpen";

import { useSshOnboardingCopy } from "./sshOnboardingCopy";

export function RemoteOpenPrimaryButton(props: {
  readonly isPanel: boolean;
  readonly compact: boolean;
  readonly disabled: boolean;
  readonly markFavoriteShortcut: boolean;
  readonly part?: "primary";
  readonly label: string;
  readonly tooltipLabel?: string;
  readonly Icon?: ComponentType<{ "aria-hidden"?: "true"; className?: string }>;
  readonly iconClassName?: string;
  readonly onClick: () => void;
}) {
  const { isPanel, compact, part, label, tooltipLabel = label, Icon, iconClassName } = props;
  const control = (
    <ThreadDetailsControl
      aria-label={tooltipLabel}
      data-toolbar-control=""
      size={isPanel ? "sm" : "xs"}
      variant={isPanel ? "ghost" : "outline"}
      {...(part !== undefined ? { part } : {})}
      panel={isPanel}
      disabled={props.disabled}
      {...(props.markFavoriteShortcut ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={props.onClick}
    >
      {Icon ? (
        <Icon
          aria-hidden="true"
          className={cn(isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5", iconClassName)}
        />
      ) : null}
      <span
        className={cn(
          compact
            ? "sr-only"
            : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {label}
      </span>
    </ThreadDetailsControl>
  );
  return <SharedTooltipTrigger render={control} label={tooltipLabel} />;
}

export function RemoteOpenSshWebMenuItem({
  visible,
  selected,
  disabled,
  onSelect,
}: {
  readonly visible: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  const copy = useSshOnboardingCopy();
  if (!visible) return null;

  return (
    <MenuItem disabled={disabled} onClick={onSelect}>
      <VisualStudioCode aria-hidden="true" className="text-foreground opacity-100" />
      <MenuItemLabel>{copy.webEditorName}</MenuItemLabel>
      {selected ? <CheckIcon aria-hidden="true" className="ms-auto size-3.5 text-primary" /> : null}
    </MenuItem>
  );
}

function formatSshHostMenuLabel(prefix: string, target: string): string {
  return prefix.endsWith("：") ? `${prefix}${target}` : `${prefix} ${target}`;
}

export function RemoteOpenSshMenuItem({
  remote,
  hasEditors,
  onManageKeys,
}: {
  readonly remote: Exclude<RemoteOpenState, { readonly mode: "local-exec" }>;
  readonly hasEditors: boolean;
  readonly onManageKeys: () => void;
}) {
  const router = useRouter({ warn: false });
  const copy = useSshOnboardingCopy();
  if (!hasEditors) return null;

  const hostLabel =
    remote.mode === "remote-links"
      ? formatSshHostMenuLabel(copy.sshHostMenuPrefix, formatRemoteOpenSshTarget(remote.host))
      : copy.configureSshHostMenuItem;

  return (
    <>
      <MenuSeparator />
      <MenuItem onClick={onManageKeys}>
        <KeyRoundIcon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel className="max-w-56">{copy.manageKeysMenuItem}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        onClick={() => {
          void router?.navigate({ to: "/settings/general", hash: "remote-open-ssh" });
        }}
      >
        <Settings2Icon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel className="max-w-56">{hostLabel}</MenuItemLabel>
      </MenuItem>
    </>
  );
}
