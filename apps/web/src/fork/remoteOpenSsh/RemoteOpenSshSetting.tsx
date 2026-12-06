import {
  formatRemoteOpenSshTarget,
  parseRemoteOpenSshTarget,
  type EnvironmentId,
  type RemoteOpenTarget,
} from "@t3tools/contracts";
import { useState } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Input } from "~/components/ui/input";
import { useRemoteOpenState } from "~/remoteOpen";
import { useEnvironments } from "~/state/environments";

import { REMOTE_OPEN_SSH_COPY as COPY } from "../forkCopy";
import { useRemoteOpenSshOverride } from "./remoteOpenSshOverride";

function formatServerTargetSource(kind: RemoteOpenTarget["kind"]): string {
  switch (kind) {
    case "configured":
      return "server";
    case "tailscale":
      return "Tailscale";
    case "mdns":
      return "mDNS, LAN only";
  }
}

function RemoteOpenSshEnvironmentRow({
  environmentId,
  label,
  serverDefault,
  isPrimarySearchTarget,
  showEnvironmentName,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverDefault: RemoteOpenTarget | undefined;
  readonly isPrimarySearchTarget: boolean;
  readonly showEnvironmentName: boolean;
}) {
  const setting = useSearchableSetting();
  const [override, setOverride] = useRemoteOpenSshOverride(environmentId);
  const remoteState = useRemoteOpenState(environmentId);
  const [editingDraft, setEditingDraft] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const displayedValue = editingDraft ?? override ?? "";

  const commit = () => {
    if (editingDraft === null) return;
    const parsed = parseRemoteOpenSshTarget(editingDraft);
    if (parsed._tag === "invalid") {
      setValidationError(parsed.reason);
      return;
    }
    setOverride(editingDraft);
    setEditingDraft(null);
    setValidationError(null);
  };

  const statusNote =
    remoteState.mode === "local-exec"
      ? "Currently opens locally on this machine without SSH."
      : serverDefault !== undefined
        ? `Server default: ${formatRemoteOpenSshTarget(serverDefault)} (${formatServerTargetSource(serverDefault.kind)}).`
        : "Server default: none. Set a host, user@host:port, or alias here, or run fork/scripts/setup-vscode-remote-ssh.sh locally.";

  const rowIdentity = isPrimarySearchTarget
    ? {
        ...setting("remote-open-ssh"),
        ...(showEnvironmentName ? { title: `${label} (${COPY.title})` } : {}),
      }
    : {
        id: `remote-open-ssh-${environmentId}`,
        title: `${label} (${COPY.title})`,
      };

  return (
    <SettingsRow
      {...rowIdentity}
      description={
        <>
          <span>{COPY.description}</span>{" "}
          <span className="text-muted-foreground/80">{statusNote}</span>
          {validationError !== null ? (
            <span className="mt-1 block text-destructive" role="alert">
              {validationError}
            </span>
          ) : null}
        </>
      }
      resetAction={
        override !== null ? (
          <SettingResetButton
            ariaLabel={COPY.reset}
            onClick={() => {
              setOverride("");
              setEditingDraft(null);
              setValidationError(null);
            }}
          />
        ) : null
      }
      control={
        <Input
          size="sm"
          className="w-full sm:w-64"
          placeholder={COPY.placeholder}
          value={displayedValue}
          aria-label={showEnvironmentName ? `${COPY.title} for ${label}` : COPY.title}
          aria-invalid={validationError !== null}
          onChange={(event) => {
            setEditingDraft(event.target.value);
            if (validationError !== null) setValidationError(null);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            }
            if (event.key === "Escape" && editingDraft !== null) {
              event.preventDefault();
              event.stopPropagation();
              setEditingDraft(null);
              setValidationError(null);
            }
          }}
        />
      }
    />
  );
}

/** Settings > General section for per-browser SSH host/alias overrides used by Open in VS Code. */
export function RemoteOpenSshSetting() {
  const { environments } = useEnvironments();
  if (environments.length === 0) return null;

  return (
    <SettingsSection id="remote-open-ssh-section" title={COPY.section}>
      {environments.map((environment, index) => (
        <RemoteOpenSshEnvironmentRow
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          serverDefault={environment.serverConfig?.remoteOpenTargets?.[0]}
          isPrimarySearchTarget={index === 0}
          showEnvironmentName={environments.length > 1}
        />
      ))}
    </SettingsSection>
  );
}
