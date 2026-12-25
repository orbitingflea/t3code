import { resolveCurrentOriginPairingUrl } from "@t3tools/client-runtime/environment-access";

export type ClientAppTargetId = "desktop" | "android-nitro" | "android-mobile";

export interface ClientAppTarget {
  readonly id: ClientAppTargetId;
  readonly buttonLabel: string;
}

export const DESKTOP_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "desktop",
    buttonLabel: "Open in desktop app",
  },
];

export const MOBILE_TARGETS: ReadonlyArray<ClientAppTarget> = [
  {
    id: "android-nitro",
    buttonLabel: "Open in Nitro",
  },
  {
    id: "android-mobile",
    buttonLabel: "Open in T3 Code Preview",
  },
];

export function canOpenCurrentOriginInClientApp(currentHref: string): boolean {
  return resolveCurrentOriginPairingUrl("probe", currentHref) !== null;
}
