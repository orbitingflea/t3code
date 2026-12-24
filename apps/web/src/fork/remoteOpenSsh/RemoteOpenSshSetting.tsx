import {
  formatRemoteOpenSshTarget,
  parseRemoteOpenSshTarget,
} from "@t3tools/contracts/fork/remoteOpenSshTarget";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RemoteOpenTarget } from "@t3tools/contracts/editor";
import { useState } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useRemoteOpenState } from "~/remoteOpen";
import { useEnvironments } from "~/state/environments";

import { useRemoteOpenSshOverride } from "./remoteOpenSshOverride";
import { useSshOnboardingCopy } from "./sshOnboardingCopy";
import { useManageSshKeysDialog } from "./useRemoteOpenSshFlow";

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
  const copy = useSshOnboardingCopy();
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
      ? copy.settingsLocalStatus
      : serverDefault !== undefined
        ? copy.settingsServerDefaultStatus(
            formatRemoteOpenSshTarget(serverDefault),
            formatServerTargetSource(serverDefault.kind),
          )
        : copy.settingsNoServerDefaultStatus;

  const rowIdentity = isPrimarySearchTarget
    ? {
        ...setting("remote-open-ssh"),
        title: showEnvironmentName
          ? `${label} (${copy.settingsHostTitle})`
          : copy.settingsHostTitle,
      }
    : {
        id: `remote-open-ssh-${environmentId}`,
        title: `${label} (${copy.settingsHostTitle})`,
      };

  return (
    <SettingsRow
      {...rowIdentity}
      description={
        <>
          <span>{copy.settingsHostDescription}</span>{" "}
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
            ariaLabel={copy.settingsHostReset}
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
          placeholder={copy.settingsHostPlaceholder}
          value={displayedValue}
          aria-label={
            showEnvironmentName ? `${copy.settingsHostTitle} for ${label}` : copy.settingsHostTitle
          }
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

function RemoteOpenSshKeysRow({
  environmentId,
  label,
  isPrimarySearchTarget,
  showEnvironmentName,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimarySearchTarget: boolean;
  readonly showEnvironmentName: boolean;
}) {
  const copy = useSshOnboardingCopy();
  const setting = useSearchableSetting();
  const { openManageDialog, dialogNode } = useManageSshKeysDialog(environmentId);

  const rowIdentity = isPrimarySearchTarget
    ? {
        ...setting("remote-open-ssh-keys"),
        title: showEnvironmentName
          ? `${label} (${copy.settingsKeysTitle})`
          : copy.settingsKeysTitle,
      }
    : {
        id: `remote-open-ssh-keys-${environmentId}`,
        title: `${label} (${copy.settingsKeysTitle})`,
      };

  return (
    <>
      <SettingsRow
        {...rowIdentity}
        description={copy.settingsKeysDescription}
        control={
          <Button size="sm" variant="outline" onClick={openManageDialog}>
            {copy.settingsKeysButton}
          </Button>
        }
      />
      {dialogNode}
    </>
  );
}

/** Settings > General section for SSH host overrides and SSH public key management. */
export function RemoteOpenSshSetting() {
  const { environments } = useEnvironments();
  const copy = useSshOnboardingCopy();
  if (environments.length === 0) return null;

  const showEnvironmentName = environments.length > 1;

  return (
    <SettingsSection id="remote-open-ssh-section" title={copy.settingsSection}>
      {environments.map((environment, index) => (
        <RemoteOpenSshEnvironmentRow
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          serverDefault={environment.serverConfig?.remoteOpenTargets?.[0]}
          isPrimarySearchTarget={index === 0}
          showEnvironmentName={showEnvironmentName}
        />
      ))}
      {environments.map((environment, index) => (
        <RemoteOpenSshKeysRow
          key={`keys-${environment.environmentId}`}
          environmentId={environment.environmentId}
          label={environment.label}
          isPrimarySearchTarget={index === 0}
          showEnvironmentName={showEnvironmentName}
        />
      ))}
    </SettingsSection>
  );
}
