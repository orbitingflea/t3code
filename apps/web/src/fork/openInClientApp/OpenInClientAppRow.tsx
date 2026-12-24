import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { pairingScopePreset } from "@t3tools/client-runtime/environment-access";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { useManagedPolicy } from "~/state/managedPolicy";

import {
  canOpenCurrentOriginInClientApp,
  clientAppTargetsForBrowser,
  isMobileClientBrowser,
} from "./openInClientApp";

export function OpenInClientAppRow({
  environmentId,
  delegatableScopes,
}: {
  readonly environmentId: EnvironmentId;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
}) {
  const m = useMessages();
  const pairingDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    m,
  );

  if (
    pairingDenial !== undefined ||
    pairingScopePreset("standard", delegatableScopes).length === 0 ||
    typeof window === "undefined" ||
    !canOpenCurrentOriginInClientApp(window.location.href)
  ) {
    return null;
  }

  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const maxTouchPoints = typeof navigator === "undefined" ? 0 : (navigator.maxTouchPoints ?? 0);
  const targets = clientAppTargetsForBrowser(userAgent, maxTouchPoints);
  const isMobile = isMobileClientBrowser(userAgent, maxTouchPoints);

  return (
    <SettingsRow
      title="Open in app"
      description={
        isMobile
          ? "Creates a one-time pairing link and prefills this environment in the mobile app."
          : "Creates a one-time pairing link and hands this environment to the desktop app."
      }
      control={
        // A real form post: the browser drops the tap, and blocks the app, while a script waits.
        <form
          method="post"
          target="_top"
          className="flex flex-wrap items-center gap-2 sm:justify-end"
        >
          {targets.map((target) => (
            <Button
              key={target.id}
              type="submit"
              formAction={`/api/open-in-app/${target.id}`}
              size="sm"
              variant="outline"
            >
              <ExternalLinkIcon aria-hidden />
              {target.buttonLabel}
            </Button>
          ))}
        </form>
      }
    />
  );
}
