import { resolveCurrentOriginPairingUrl } from "@t3tools/client-runtime/environment-access";
import { buildPairingAppLink } from "@t3tools/shared/remote";

export type ClientAppTargetId = "desktop" | "android-nitro" | "android-mobile";

export interface ClientAppTarget {
  readonly id: ClientAppTargetId;
  readonly buttonLabel: string;
  readonly linkLabel: string;
  readonly pairingLabel: string;
}

const DESKTOP_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "desktop",
    buttonLabel: "Open in desktop app",
    linkLabel: "Open desktop app",
    pairingLabel: "Desktop app",
  },
];

const MOBILE_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "android-nitro",
    buttonLabel: "Open in Nitro",
    linkLabel: "Open Nitro",
    pairingLabel: "T3 Nitro",
  },
  {
    id: "android-mobile",
    buttonLabel: "Open in Mobile",
    linkLabel: "Open Mobile",
    pairingLabel: "T3 Mobile",
  },
];

export function isMobileClientBrowser(userAgent: string, maxTouchPoints = 0): boolean {
  return (
    /Android|iPhone|iPad|iPod/iu.test(userAgent) ||
    (/Macintosh/iu.test(userAgent) && maxTouchPoints > 1)
  );
}

export function clientAppTargetsForBrowser(
  userAgent: string,
  maxTouchPoints = 0,
): ReadonlyArray<ClientAppTarget> {
  return isMobileClientBrowser(userAgent, maxTouchPoints) ? MOBILE_TARGETS : DESKTOP_TARGETS;
}

export function canOpenCurrentOriginInClientApp(currentHref: string): boolean {
  return resolveCurrentOriginPairingUrl("probe", currentHref) !== null;
}

export function buildClientAppPairingLink(
  target: ClientAppTargetId,
  credential: string,
  currentHref: string,
): string | null {
  const pairingUrl = resolveCurrentOriginPairingUrl(credential, currentHref);
  if (pairingUrl === null) return null;
  if (target === "desktop") {
    return buildPairingAppLink(pairingUrl);
  }
  const scheme = target === "android-nitro" ? "t3nitro" : "t3code-preview";
  return `${scheme}://connections/new?${new URLSearchParams([["pairingUrl", pairingUrl]])}`;
}
