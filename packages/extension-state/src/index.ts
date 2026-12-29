import { extensionStateWasm } from "./extensionStateWasm.generated.ts";

const LOCAL_CHANGES = ["unchanged", "added", "removed"] as const;
const FLAG_OPS = ["add", "remove"] as const;
const ENV_RESOLUTIONS = ["drop", "keep-stored", "keep-in-memory", "merge-same-origin"] as const;
const RECOVERY_ACTIONS = ["none", "connect", "reset-and-reconnect"] as const;
const OFFER_KINDS = ["none", "page", "unused-link", "failed-link"] as const;
const AUTO_PAIR_ACTIONS = ["skip", "pair-local-page", "offer-link", "probe-page"] as const;
const BRIDGE_ACTIONS = ["auto-pair-local", "offer-page"] as const;

export type LocalChange = (typeof LOCAL_CHANGES)[number];
export type FlagOp = (typeof FLAG_OPS)[number];
export type EnvResolution = (typeof ENV_RESOLUTIONS)[number];
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];
export type OfferKind = (typeof OFFER_KINDS)[number];
export type AutoPairAction = (typeof AUTO_PAIR_ACTIONS)[number];
export type BridgeAction = (typeof BRIDGE_ACTIONS)[number];

export interface EnvRecoveryInput {
  readonly storedPresent: boolean;
  readonly storedValidUrl: boolean;
  readonly storedActive: boolean;
  readonly storedLocalNetwork: boolean;
  readonly inMemoryPresent: boolean;
  readonly inMemoryValidUrl: boolean;
  readonly inMemoryLocalNetwork: boolean;
  readonly sameOrigin: boolean;
  readonly removedLocally: boolean;
}

export interface EnvRecoveryDecision {
  readonly resolution: EnvResolution;
  readonly localNetwork: boolean;
  readonly action: RecoveryAction;
}

export interface OfferDecision {
  readonly next: OfferKind;
  readonly replace: boolean;
}

export interface AutoPairInput {
  readonly isOwnPairingLink: boolean;
  readonly isLocalLoopback: boolean;
  readonly isPairBrowserPath: boolean;
  readonly pairedActive: boolean;
  readonly dismissed: boolean;
  readonly attempted: boolean;
  readonly linkFailed: boolean;
  readonly currentOffer: OfferKind;
}

interface Core {
  readonly record_flag: (current: number, op: number) => number;
  readonly merge_flag: (stored: number, local: number) => number;
  readonly resolve_environment: (
    storedPresent: number,
    storedValidUrl: number,
    storedActive: number,
    storedLocalNetwork: number,
    inMemoryPresent: number,
    inMemoryValidUrl: number,
    inMemoryLocalNetwork: number,
    sameOrigin: number,
    removedLocally: number,
  ) => readonly [resolution: number, localNetwork: number, action: number];
  readonly offer_link: (
    current: number,
    linkFailed: number,
  ) => readonly [next: number, replace: number];
  readonly offer_page: (current: number) => readonly [next: number, replace: number];
  readonly link_failed: (current: number, matchesOffer: number) => number;
  readonly decide_auto_pair: (
    isOwnPairingLink: number,
    isLocalLoopback: number,
    isPairBrowserPath: number,
    pairedActive: number,
    dismissed: number,
    attempted: number,
    linkFailed: number,
    currentOffer: number,
  ) => number;
  readonly decide_bridge_ready: (isLocalLoopback: number, pairedEnded: number) => number;
}

let instance: Core | undefined;

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function loadCore(): Core {
  const module = new WebAssembly.Module(decodeBase64(extensionStateWasm));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

const core = () => (instance ??= loadCore());

/** Records a local flag mutation while persistent storage is unreadable. */
export const recordFlag = (current: LocalChange, op: FlagOp): LocalChange =>
  LOCAL_CHANGES[core().record_flag(LOCAL_CHANGES.indexOf(current), FLAG_OPS.indexOf(op))]!;

/** Merges a stored boolean flag with local mutations recorded during unreadable storage. */
export const mergeFlag = (stored: boolean, local: LocalChange): boolean =>
  core().merge_flag(Number(stored), LOCAL_CHANGES.indexOf(local)) !== 0;

/** Decides environment survival, local-network permission, and connection reset on recovery. */
export const resolveEnvironment = (input: EnvRecoveryInput): EnvRecoveryDecision => {
  const [resolution, localNetwork, action] = core().resolve_environment(
    Number(input.storedPresent),
    Number(input.storedValidUrl),
    Number(input.storedActive),
    Number(input.storedLocalNetwork),
    Number(input.inMemoryPresent),
    Number(input.inMemoryValidUrl),
    Number(input.inMemoryLocalNetwork),
    Number(input.sameOrigin),
    Number(input.removedLocally),
  );
  return {
    resolution: ENV_RESOLUTIONS[resolution]!,
    localNetwork: localNetwork !== 0,
    action: RECOVERY_ACTIONS[action]!,
  };
};

/** Decides how an arriving pairing link updates the origin's offer slot. */
export const offerLink = (current: OfferKind, failed: boolean): OfferDecision => {
  const [next, replace] = core().offer_link(OFFER_KINDS.indexOf(current), Number(failed));
  return { next: OFFER_KINDS[next]!, replace: replace !== 0 };
};

/** Decides how a T3 Code page with an active pairing bridge updates the origin's offer slot. */
export const offerPage = (current: OfferKind): OfferDecision => {
  const [next, replace] = core().offer_page(OFFER_KINDS.indexOf(current));
  return { next: OFFER_KINDS[next]!, replace: replace !== 0 };
};

/** Updates an origin's offer slot when pairing with a canonical link fails. */
export const linkFailed = (current: OfferKind, matchesOffer: boolean): OfferKind =>
  OFFER_KINDS[core().link_failed(OFFER_KINDS.indexOf(current), Number(matchesOffer))]!;

/** Decides what automatic pairing does when a tab loads or is scanned on startup. */
export const decideAutoPair = (input: AutoPairInput): AutoPairAction =>
  AUTO_PAIR_ACTIONS[
    core().decide_auto_pair(
      Number(input.isOwnPairingLink),
      Number(input.isLocalLoopback),
      Number(input.isPairBrowserPath),
      Number(input.pairedActive),
      Number(input.dismissed),
      Number(input.attempted),
      Number(input.linkFailed),
      OFFER_KINDS.indexOf(input.currentOffer),
    )
  ]!;

/** Decides whether a ready pairing bridge pairs automatically or asks the user via an offer. */
export const decideBridgeReady = (isLocalLoopback: boolean, pairedEnded: boolean): BridgeAction =>
  BRIDGE_ACTIONS[core().decide_bridge_ready(Number(isLocalLoopback), Number(pairedEnded))]!;
