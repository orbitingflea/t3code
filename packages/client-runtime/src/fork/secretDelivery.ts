import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import * as Cause from "effect/Cause";
import { mSource, msg, type M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  secretRequestLink,
  secretRequestReasonLinks,
  secretRequestReasonParts,
} from "../secretRequest.ts";
import { squashAtomCommandFailure } from "../state/runtime.ts";

export type SecretDeliveryItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_delivery" }
>;

export const SECRET_DELIVERY_MASK = "••••••••••••";

const MAX_TIMEOUT_MS = 2_147_483_647;
const COPIED_RESET_MS = 2_000;

export const secretDeliveryPrivacyLabel = (resolve: M = mSource): string =>
  resolve(msg("Available for 24h"));

export const secretDeliveryPrivacyNote = (resolve: M = mSource): string =>
  resolve(msg("Kept out of chat and model context. Available to view or copy for 24 hours."));

export interface SecretDeliveryFieldDisplay {
  readonly key: string;
  readonly label: string;
  readonly labelDirection: TextDirection | undefined;
}

export function secretDeliveryFields(
  item: Pick<SecretDeliveryItem, "label" | "fields">,
): ReadonlyArray<SecretDeliveryFieldDisplay> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        labelDirection: textDirection(item.label),
      },
    ];
  }
  return item.fields.map((field, index) => ({
    key: String(index),
    label: field.label,
    labelDirection: textDirection(field.label),
  }));
}

export type SecretDeliveryDisplay =
  | { readonly kind: "active"; readonly expiresAtMs: number }
  | { readonly kind: "expired"; readonly label: string }
  | { readonly kind: "unavailable"; readonly label: string };

export function secretDeliveryExpiredDisplay(
  resolve: M = mSource,
): Extract<SecretDeliveryDisplay, { readonly kind: "expired" }> {
  return { kind: "expired", label: resolve(msg("Expired")) };
}

export function secretDeliveryRemainingMs(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  nowMs: number,
): number {
  const expiresAtMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return 0;
  return Math.max(0, expiresAtMs - nowMs);
}

export function secretDeliveryDisplay(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  visibility: "local" | "inherited" | "synthetic",
  nowMs: number,
  canRead: boolean,
  resolve: M = mSource,
): SecretDeliveryDisplay {
  const expiresAtMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    return secretDeliveryExpiredDisplay(resolve);
  }
  if (visibility !== "local") {
    return { kind: "unavailable", label: resolve(msg("Available in the original thread")) };
  }
  if (!canRead) {
    return { kind: "unavailable", label: resolve(msg("Private secret")) };
  }
  return { kind: "active", expiresAtMs };
}

export function secretDeliveryLink(item: Pick<SecretDeliveryItem, "url" | "reason">) {
  return secretRequestLink(item);
}

export function secretDeliveryReasonLinks(reason: string): ReadonlyArray<string> {
  return secretRequestReasonLinks(reason);
}

export function secretDeliveryReasonParts(item: Pick<SecretDeliveryItem, "url" | "reason">) {
  return secretRequestReasonParts(item);
}

function secretDeliveryErrorReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("_tag" in error && error._tag === "SecretDeliveryError" && "reason" in error) {
    return typeof error.reason === "string" ? error.reason : undefined;
  }
  return undefined;
}

export function isSecretDeliveryGoneError(error: unknown): boolean {
  const reason = secretDeliveryErrorReason(error);
  return reason === "expired" || reason === "not_found";
}

export function secretDeliveryFailureMessage(error: unknown, resolve: M = mSource): string {
  const reason = secretDeliveryErrorReason(error);
  if (reason === "expired") return resolve(msg("This secret has expired."));
  if (reason === "not_found") return resolve(msg("This secret is no longer available."));
  if (reason === "unavailable") {
    return resolve(msg("Secret delivery is unavailable on this server."));
  }
  if (reason === "read_failed" || reason === "load_failed") {
    return resolve(msg("Could not read this secret."));
  }
  return errorDisplayMessage(error, resolve) || resolve(msg("Could not read this secret."));
}

export type SecretDeliveryReadResult =
  | {
      readonly _tag: "Success";
      readonly value: { readonly values: Readonly<Record<string, string>> };
    }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

export type SecretDeliveryCopyResult = "copied" | "aborted" | "failed";

export type SecretDeliveryErrorKind =
  | { readonly kind: "missing_value" }
  | { readonly kind: "copy_failed" }
  | { readonly kind: "read_failed"; readonly failure: unknown };

export function secretDeliveryErrorMessage(
  error: SecretDeliveryErrorKind | null,
  resolve: M = mSource,
): string | null {
  if (error === null) return null;
  switch (error.kind) {
    case "missing_value":
      return resolve(msg("This secret value is missing."));
    case "copy_failed":
      return resolve(msg("Could not copy to clipboard."));
    case "read_failed":
      return secretDeliveryFailureMessage(error.failure, resolve);
  }
}

export interface SecretDeliveryState {
  readonly nowMs: number;
  readonly serverExpired: boolean;
  readonly values: Readonly<Record<string, string>> | null;
  readonly revealedKeys: ReadonlySet<string>;
  readonly copiedKey: string | null;
  readonly loading: boolean;
  readonly error: SecretDeliveryErrorKind | null;
}

export interface SecretDeliveryControllerOptions {
  readonly item: Pick<SecretDeliveryItem, "id" | "threadId" | "expiresAt">;
  readonly visibility: "local" | "inherited" | "synthetic";
  readonly canRead: boolean;
  readonly readSecret: () => Promise<SecretDeliveryReadResult>;
  /**
   * Receives a lazy factory so web clients can start clipboard writes inside the user gesture
   * before the server responds.
   */
  readonly copyToClipboard: (
    resolveValue: () => string | null | Promise<string | null>,
  ) => Promise<SecretDeliveryCopyResult>;
  readonly now?: () => number;
}

export interface SecretDeliveryController {
  readonly getSnapshot: () => SecretDeliveryState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly sync: (options: SecretDeliveryControllerOptions) => void;
  readonly toggleReveal: (key: string) => Promise<void>;
  readonly copyField: (key: string) => Promise<void>;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

function scheduleTimer(delayMs: number, run: () => void): () => void {
  // oxlint-disable-next-line effecttsgo/global-timers -- UI card controller runs outside an Effect runtime.
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
}

export function createSecretDeliveryController(
  initialOptions: SecretDeliveryControllerOptions,
): SecretDeliveryController {
  let options = initialOptions;
  const now = () => (options.now ?? Date.now)();
  let generation = 0;
  let cancelExpiryTimer: (() => void) | null = null;
  let cancelCopiedTimer: (() => void) | null = null;
  const listeners = new Set<() => void>();

  let state: SecretDeliveryState = {
    nowMs: now(),
    serverExpired: false,
    values: null,
    revealedKeys: EMPTY_KEYS,
    copiedKey: null,
    loading: false,
    error: null,
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const update = (patch: Partial<SecretDeliveryState>) => {
    state = { ...state, ...patch };
    notify();
  };

  const clearExpiryTimer = () => {
    if (cancelExpiryTimer !== null) {
      cancelExpiryTimer();
      cancelExpiryTimer = null;
    }
  };

  const clearCopiedTimer = () => {
    if (cancelCopiedTimer !== null) {
      cancelCopiedTimer();
      cancelCopiedTimer = null;
    }
  };

  const isActive = (nowMs: number): boolean =>
    !state.serverExpired &&
    secretDeliveryDisplay(options.item, options.visibility, nowMs, options.canRead).kind ===
      "active";

  const scheduleExpiryTimer = () => {
    clearExpiryTimer();
    if (listeners.size === 0) return;
    const currentNow = now();
    if (!isActive(currentNow)) return;
    const remaining = secretDeliveryRemainingMs(options.item, currentNow);
    cancelExpiryTimer = scheduleTimer(Math.min(remaining, MAX_TIMEOUT_MS), () => {
      cancelExpiryTimer = null;
      const tickNow = now();
      if (!isActive(tickNow)) {
        generation += 1;
        clearCopiedTimer();
        update({
          nowMs: tickNow,
          values: null,
          revealedKeys: EMPTY_KEYS,
          copiedKey: null,
          loading: false,
          error: null,
        });
        return;
      }
      update({ nowMs: tickNow });
      scheduleExpiryTimer();
    });
  };

  const scheduleCopiedReset = (key: string) => {
    clearCopiedTimer();
    cancelCopiedTimer = scheduleTimer(COPIED_RESET_MS, () => {
      cancelCopiedTimer = null;
      if (state.copiedKey === key) {
        update({ copiedKey: null });
      }
    });
  };

  const fetchValues = async (
    fetchGeneration: number,
    cache: boolean,
  ): Promise<Readonly<Record<string, string>> | null> => {
    update({ loading: true, error: null });
    const result = await options.readSecret();
    if (fetchGeneration !== generation) return null;
    if (result._tag === "Success") {
      update({
        loading: false,
        ...(cache ? { values: result.value.values } : {}),
      });
      return result.value.values;
    }
    if (!Cause.hasInterruptsOnly(result.cause)) {
      const failure = squashAtomCommandFailure(result);
      if (isSecretDeliveryGoneError(failure)) {
        generation += 1;
        clearExpiryTimer();
        clearCopiedTimer();
        update({
          loading: false,
          serverExpired: true,
          values: null,
          revealedKeys: EMPTY_KEYS,
          copiedKey: null,
          error: null,
        });
        return null;
      }
      update({
        loading: false,
        error: { kind: "read_failed", failure },
      });
      return null;
    }
    update({ loading: false });
    return null;
  };

  const toggleReveal = async (key: string): Promise<void> => {
    if (state.revealedKeys.has(key)) {
      const next = new Set(state.revealedKeys);
      next.delete(key);
      update({
        revealedKeys: next,
        values: next.size === 0 ? null : state.values,
        error: null,
      });
      return;
    }
    if (state.loading) return;
    if (state.values !== null) {
      const next = new Set(state.revealedKeys);
      next.add(key);
      update({ revealedKeys: next, error: null });
      return;
    }
    const fetchGeneration = generation;
    const loaded = await fetchValues(fetchGeneration, true);
    if (loaded === null || fetchGeneration !== generation) return;
    const next = new Set(state.revealedKeys);
    next.add(key);
    update({ revealedKeys: next });
  };

  const copyField = async (key: string): Promise<void> => {
    if (state.loading) return;
    const copyGeneration = generation;
    if (state.error !== null) {
      update({ error: null });
    }
    let aborted = false;
    const readKey = (loaded: Readonly<Record<string, string>>): string | null => {
      const secret = Object.hasOwn(loaded, key) ? loaded[key] : undefined;
      if (secret === undefined) {
        aborted = true;
        if (copyGeneration === generation) {
          update({
            error: { kind: "missing_value" },
            ...(state.revealedKeys.size === 0 ? { values: null } : {}),
          });
        }
        return null;
      }
      return secret;
    };

    let outcome: SecretDeliveryCopyResult;
    try {
      outcome = await options.copyToClipboard(() => {
        if (state.values !== null) {
          return readKey(state.values);
        }
        return fetchValues(copyGeneration, false).then((loaded) => {
          if (loaded === null || copyGeneration !== generation) {
            aborted = true;
            return null;
          }
          return readKey(loaded);
        });
      });
    } catch {
      outcome = aborted ? "aborted" : "failed";
    }

    if (copyGeneration !== generation) return;
    if (outcome === "aborted" || aborted) {
      if (state.revealedKeys.size === 0 && state.values !== null) {
        update({ values: null });
      }
      return;
    }
    if (outcome === "failed") {
      update({
        error: { kind: "copy_failed" },
        ...(state.revealedKeys.size === 0 ? { values: null } : {}),
      });
      return;
    }
    update({
      error: null,
      copiedKey: key,
      ...(state.revealedKeys.size === 0 ? { values: null } : {}),
    });
    scheduleCopiedReset(key);
  };

  const sync = (nextOptions: SecretDeliveryControllerOptions) => {
    const itemChanged =
      nextOptions.item.id !== options.item.id ||
      nextOptions.item.threadId !== options.item.threadId;
    const expiryInputsChanged =
      nextOptions.item.expiresAt !== options.item.expiresAt ||
      nextOptions.visibility !== options.visibility ||
      nextOptions.canRead !== options.canRead;
    options = nextOptions;

    if (itemChanged) {
      generation += 1;
      clearCopiedTimer();
      update({
        nowMs: now(),
        serverExpired: false,
        values: null,
        revealedKeys: EMPTY_KEYS,
        copiedKey: null,
        loading: false,
        error: null,
      });
      scheduleExpiryTimer();
      return;
    }

    if (expiryInputsChanged) {
      const currentNow = now();
      if (!isActive(currentNow)) {
        generation += 1;
        clearExpiryTimer();
        clearCopiedTimer();
        if (
          state.values !== null ||
          state.revealedKeys.size > 0 ||
          state.copiedKey !== null ||
          state.loading ||
          state.error !== null
        ) {
          update({
            nowMs: currentNow,
            values: null,
            revealedKeys: EMPTY_KEYS,
            copiedKey: null,
            loading: false,
            error: null,
          });
        }
        return;
      }
      scheduleExpiryTimer();
    }
  };

  const subscribe = (listener: () => void) => {
    const wasEmpty = listeners.size === 0;
    listeners.add(listener);
    if (wasEmpty) {
      scheduleExpiryTimer();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        generation += 1;
        clearExpiryTimer();
        clearCopiedTimer();
      }
    };
  };

  return {
    getSnapshot: () => state,
    subscribe,
    sync,
    toggleReveal,
    copyField,
  };
}
