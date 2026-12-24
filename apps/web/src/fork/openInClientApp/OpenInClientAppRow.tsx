import { toServerClock } from "@t3tools/client-runtime/clock";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  type AccessPairingLink,
  pairingScopePreset,
} from "@t3tools/client-runtime/environment-access";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useNowSecond } from "~/hooks/useNowSecond";
import { authEnvironment } from "~/state/auth";
import { useManagedPolicy } from "~/state/managedPolicy";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  buildClientAppPairingLink,
  canOpenCurrentOriginInClientApp,
  clientAppTargetsForBrowser,
  isMobileClientBrowser,
  type ClientAppTarget,
  type ClientAppTargetId,
} from "./openInClientApp";

interface ReadyClientAppLink {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly expiresAtMs: number;
}

function triggerClientAppLink(href: string) {
  try {
    (window.top ?? window).location.assign(href);
  } catch {
    window.location.assign(href);
  }
}

function ReadyClientAppLinkStatus({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: ReadyClientAppLink;
}) {
  const nowMs = toServerClock(environmentId, useNowSecond());
  if (link.expiresAtMs <= nowMs) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      <span>Pairing link ready.</span>
      <a
        href={link.href}
        target="_top"
        className="font-medium text-foreground underline underline-offset-2"
      >
        {link.label}
      </a>
    </span>
  );
}

export function OpenInClientAppRow({
  environmentId,
  delegatableScopes,
  activePairingLinks,
  onPairingLinkCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly activePairingLinks: ReadonlyArray<AccessPairingLink> | null;
  readonly onPairingLinkCreated: (result: AuthPairingCredentialResult) => void;
}) {
  const m = useMessages();
  const pairingDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    m,
  );
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [openingTargetId, setOpeningTargetId] = useState<ClientAppTargetId | null>(null);
  const [readyLink, setReadyLink] = useState<ReadyClientAppLink | null>(null);
  const [seenReadyLinkId, setSeenReadyLinkId] = useState<string | null>(null);

  const isReadyLinkInActiveList =
    readyLink !== null && activePairingLinks?.some((link) => link.id === readyLink.id) === true;
  if (readyLink !== null && isReadyLinkInActiveList && seenReadyLinkId !== readyLink.id) {
    setSeenReadyLinkId(readyLink.id);
  }

  const activeReadyLink =
    readyLink !== null && !(seenReadyLinkId === readyLink.id && !isReadyLinkInActiveList)
      ? readyLink
      : null;

  const scopes = pairingScopePreset("standard", delegatableScopes);
  if (
    pairingDenial !== undefined ||
    scopes.length === 0 ||
    typeof window === "undefined" ||
    !canOpenCurrentOriginInClientApp(window.location.href)
  ) {
    return null;
  }

  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const maxTouchPoints = typeof navigator === "undefined" ? 0 : (navigator.maxTouchPoints ?? 0);
  const targets = clientAppTargetsForBrowser(userAgent, maxTouchPoints);
  const isMobile = isMobileClientBrowser(userAgent, maxTouchPoints);

  const handleOpenInApp = async (target: ClientAppTarget) => {
    if (
      openingTargetId !== null ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !scopes.every((scope) => readEnvironmentScope(environmentId, scope))
    ) {
      return;
    }

    setReadyLink(null);
    setOpeningTargetId(target.id);
    const result = await createPairingCredential({
      environmentId,
      input: { label: target.pairingLabel, scopes },
    });
    setOpeningTargetId(null);

    if (result._tag === "Success") {
      onPairingLinkCreated(result.value);
      const href = buildClientAppPairingLink(
        target.id,
        result.value.credential,
        window.location.href,
      );
      if (href !== null) {
        setReadyLink({
          id: result.value.id,
          label: target.linkLabel,
          href,
          expiresAtMs: DateTime.toEpochMillis(result.value.expiresAt),
        });
        triggerClientAppLink(href);
      }
      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : "Failed to create pairing URL.";
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open in app",
          description: message,
        }),
      );
    }
  };

  return (
    <SettingsRow
      title="Open in app"
      description={
        isMobile
          ? "Creates a one-time pairing link and prefills this environment in the mobile app."
          : "Creates a one-time pairing link and hands this environment to the desktop app."
      }
      status={
        activeReadyLink ? (
          <ReadyClientAppLinkStatus environmentId={environmentId} link={activeReadyLink} />
        ) : null
      }
      control={
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          {targets.map((target) => (
            <Button
              key={target.id}
              size="sm"
              variant="outline"
              disabled={openingTargetId !== null}
              onClick={() => void handleOpenInApp(target)}
            >
              <ExternalLinkIcon aria-hidden />
              {openingTargetId === target.id ? "Opening…" : target.buttonLabel}
            </Button>
          ))}
        </div>
      }
    />
  );
}
