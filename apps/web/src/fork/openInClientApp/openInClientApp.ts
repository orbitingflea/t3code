import { resolveCurrentOriginPairingUrl } from "@t3tools/client-runtime/environment-access";

export type ClientAppTargetId = "desktop" | "android-nitro" | "android-mobile";

export interface ClientAppTarget {
  readonly id: ClientAppTargetId;
  readonly buttonLabel: string;
}

const DESKTOP_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "desktop",
    buttonLabel: "Open in desktop app",
  },
];

const MOBILE_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "android-nitro",
    buttonLabel: "Open in Nitro",
  },
  {
    id: "android-mobile",
    buttonLabel: "Open in Mobile",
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
