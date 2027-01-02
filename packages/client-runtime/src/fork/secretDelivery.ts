import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import * as Cause from "effect/Cause";
import { mSource, msg, type M } from "gt-i18n";

import { deadlineAfter, deadlineStore } from "../clock.ts";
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
const SECRET_DELIVERY_COPIED_RESET_MS = 2_000;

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

export function secretDeliveryRemainingMs(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  nowMs: number,
): number {
  const expiresAtMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return 0;
  return Math.max(0, expiresAtMs - nowMs);
}

function secretDeliveryStatusDisplay(
  expiresAtMs: number,
  visibility: "local" | "inherited" | "synthetic",
  canRead: boolean,
  expired: boolean,
  resolve: M,
): SecretDeliveryDisplay {
  if (expired) {
    return { kind: "expired", label: resolve(msg("Expired")) };
  }
  if (visibility !== "local") {
    return { kind: "unavailable", label: resolve(msg("Available in the original thread")) };
  }
  if (!canRead) {
    return { kind: "unavailable", label: resolve(msg("Private secret")) };
  }
  return { kind: "active", expiresAtMs };
}

export function secretDeliveryDisplay(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  visibility: "local" | "inherited" | "synthetic",
  nowMs: number,
  canRead: boolean,
  resolve: M = mSource,
): SecretDeliveryDisplay {
  const expiresAtMs = Date.parse(item.expiresAt);
  return secretDeliveryStatusDisplay(
    expiresAtMs,
    visibility,
    canRead,
    !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs,
    resolve,
  );
}

export function secretDeliveryCardDisplay(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  visibility: "local" | "inherited" | "synthetic",
  canRead: boolean,
  expired: boolean,
  resolve: M = mSource,
): SecretDeliveryDisplay {
  const expiresAtMs = Date.parse(item.expiresAt);
  return secretDeliveryStatusDisplay(
    expiresAtMs,
    visibility,
    canRead,
    expired || !Number.isFinite(expiresAtMs),
    resolve,
  );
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
  if (reason === "load_failed") return resolve(msg("Could not load the delivered secret."));
  if (reason === "read_failed") return resolve(msg("Could not read the secret."));
  if (reason === "unavailable") {
    return resolve(msg("Secret delivery is unavailable on this server."));
  }
  return errorDisplayMessage(error, resolve) || resolve(msg("Could not read this secret."));
}

export type SecretDeliveryReadResult =
  | {
      readonly _tag: "Success";
      readonly value: { readonly values: Readonly<Record<string, string>> };
    }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

export type SecretDeliveryReadAction = () => Promise<SecretDeliveryReadResult>;

export type SecretDeliveryCopyAction = (
  text: string | Promise<string | null>,
) => boolean | Promise<boolean>;

export type SecretDeliveryCardError =
  | { readonly kind: "read"; readonly failure: unknown }
  | { readonly kind: "missing_value" }
  | { readonly kind: "clipboard" };

export function secretDeliveryCardErrorMessage(
  error: SecretDeliveryCardError,
  resolve: M = mSource,
): string {
  switch (error.kind) {
    case "read":
      return secretDeliveryFailureMessage(error.failure, resolve);
    case "missing_value":
      return resolve(msg("This secret value is missing."));
    case "clipboard":
      return resolve(msg("Could not copy to clipboard."));
  }
}

export interface SecretDeliveryCardState {
  readonly expired: boolean;
  readonly values: Readonly<Record<string, string>> | null;
  readonly revealedKeys: ReadonlySet<string>;
  readonly copiedKey: string | null;
  readonly loading: boolean;
  readonly error: SecretDeliveryCardError | null;
}

export interface SecretDeliveryCardControllerOptions {
  readonly expiresAt: string;
  readonly copiedResetMs?: number;
}

/** Shared state controller for delivered secret cards across all clients. */
export interface SecretDeliveryCardController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SecretDeliveryCardState;
  readonly toggleReveal: (key: string, readSecret: SecretDeliveryReadAction) => Promise<void>;
  readonly copyField: (
    key: string,
    readSecret: SecretDeliveryReadAction,
    copySecret: SecretDeliveryCopyAction,
  ) => Promise<void>;
  readonly dispose: () => void;
}

const EMPTY_REVEALED_KEYS: ReadonlySet<string> = new Set();

export function createSecretDeliveryCardController(
  options: SecretDeliveryCardControllerOptions,
): SecretDeliveryCardController {
  const expiresAtMs = Date.parse(options.expiresAt);
  const expirationStore = Number.isFinite(expiresAtMs) ? deadlineStore(expiresAtMs) : null;
  const copiedResetMs = options.copiedResetMs ?? SECRET_DELIVERY_COPIED_RESET_MS;
  const listeners = new Set<() => void>();

  let disposed = false;
  let sessionGeneration = 0;
  let copyGeneration = 0;
  let stopExpiration = () => {};
  let stopCopiedReset = () => {};

  let state: SecretDeliveryCardState = {
    expired: expirationStore === null || expirationStore.getSnapshot(),
    values: null,
    revealedKeys: EMPTY_REVEALED_KEYS,
    copiedKey: null,
    loading: false,
    error: null,
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const update = (patch: Partial<SecretDeliveryCardState>) => {
    state = { ...state, ...patch };
    notify();
  };

  const clearCopiedReset = () => {
    stopCopiedReset();
    stopCopiedReset = () => {};
  };

  const clearExpiration = () => {
    stopExpiration();
    stopExpiration = () => {};
  };

  const markExpired = () => {
    clearExpiration();
    clearCopiedReset();
    if (
      state.expired &&
      state.values === null &&
      state.revealedKeys.size === 0 &&
      state.copiedKey === null &&
      !state.loading &&
      state.error === null
    ) {
      return;
    }
    update({
      expired: true,
      values: null,
      revealedKeys: EMPTY_REVEALED_KEYS,
      copiedKey: null,
      loading: false,
      error: null,
    });
  };

  const markCopied = (key: string) => {
    clearCopiedReset();
    update({ copiedKey: key, loading: false, error: null });
    if (copiedResetMs > 0) {
      stopCopiedReset = deadlineStore(deadlineAfter(copiedResetMs)).subscribe(() => {
        stopCopiedReset = () => {};
        if (!disposed && state.copiedKey === key) {
          update({ copiedKey: null });
        }
      });
    }
  };

  return {
    subscribe(listener) {
      if (disposed) return () => {};
      if (listeners.size === 0) {
        sessionGeneration += 1;
        if (!state.expired && expirationStore !== null) {
          if (expirationStore.getSnapshot()) {
            markExpired();
          } else {
            stopExpiration = expirationStore.subscribe(markExpired);
          }
        }
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          sessionGeneration += 1;
          clearExpiration();
          clearCopiedReset();
          if (
            state.values !== null ||
            state.revealedKeys.size > 0 ||
            state.copiedKey !== null ||
            state.loading
          ) {
            state = {
              ...state,
              values: null,
              revealedKeys: EMPTY_REVEALED_KEYS,
              copiedKey: null,
              loading: false,
            };
          }
        }
      };
    },

    getSnapshot() {
      return state;
    },

    async toggleReveal(key, readSecret) {
      if (disposed) return;
      expirationStore?.refresh();
      if (state.expired || state.loading) return;

      if (state.revealedKeys.has(key)) {
        const next = new Set(state.revealedKeys);
        next.delete(key);
        update({
          revealedKeys: next.size === 0 ? EMPTY_REVEALED_KEYS : next,
          values: next.size === 0 ? null : state.values,
          error: null,
        });
        return;
      }

      if (state.values !== null) {
        if (!Object.hasOwn(state.values, key) || state.values[key] === undefined) {
          update({ error: { kind: "missing_value" } });
          return;
        }
        const next = new Set(state.revealedKeys);
        next.add(key);
        update({ revealedKeys: next, error: null });
        return;
      }

      const session = sessionGeneration;
      update({ loading: true, error: null });
      let result: SecretDeliveryReadResult;
      try {
        result = await readSecret();
      } catch (failure) {
        if (disposed || session !== sessionGeneration || state.expired) return;
        update({ loading: false, error: { kind: "read", failure } });
        return;
      }

      if (disposed || session !== sessionGeneration || state.expired) return;

      if (result._tag === "Success") {
        const loaded = result.value.values;
        if (!Object.hasOwn(loaded, key) || loaded[key] === undefined) {
          update({ loading: false, error: { kind: "missing_value" } });
          return;
        }
        const next = new Set(state.revealedKeys);
        next.add(key);
        update({ loading: false, values: loaded, revealedKeys: next, error: null });
        return;
      }

      if (Cause.hasInterruptsOnly(result.cause)) {
        update({ loading: false });
        return;
      }
      const failure = squashAtomCommandFailure(result);
      if (isSecretDeliveryGoneError(failure)) {
        markExpired();
        return;
      }
      update({ loading: false, error: { kind: "read", failure } });
    },

    async copyField(key, readSecret, copySecret) {
      if (disposed) return;
      expirationStore?.refresh();
      if (state.expired || state.loading) return;

      const session = sessionGeneration;
      const generation = ++copyGeneration;

      if (state.values !== null) {
        const secret = Object.hasOwn(state.values, key) ? state.values[key] : undefined;
        if (secret === undefined) {
          update({ error: { kind: "missing_value" } });
          return;
        }
        update({ error: null });
        let copied = false;
        try {
          copied = await copySecret(secret);
        } catch {
          copied = false;
        }
        if (
          disposed ||
          session !== sessionGeneration ||
          state.expired ||
          generation !== copyGeneration
        ) {
          return;
        }
        if (!copied) {
          update({ error: { kind: "clipboard" } });
          return;
        }
        markCopied(key);
        return;
      }

      update({ loading: true, error: null });

      const readOutcomePromise: Promise<
        { readonly status: "ready"; readonly secret: string } | { readonly status: "handled" }
      > = (async () => {
        let result: SecretDeliveryReadResult;
        try {
          result = await readSecret();
        } catch (failure) {
          if (!disposed && session === sessionGeneration && !state.expired) {
            update({ loading: false, error: { kind: "read", failure } });
          }
          return { status: "handled" };
        }

        if (disposed || session !== sessionGeneration || state.expired) {
          return { status: "handled" };
        }

        if (result._tag === "Success") {
          const loaded = result.value.values;
          const secret = Object.hasOwn(loaded, key) ? loaded[key] : undefined;
          if (secret === undefined) {
            update({ loading: false, error: { kind: "missing_value" } });
            return { status: "handled" };
          }
          return { status: "ready", secret };
        }

        if (Cause.hasInterruptsOnly(result.cause)) {
          update({ loading: false });
          return { status: "handled" };
        }
        const failure = squashAtomCommandFailure(result);
        if (isSecretDeliveryGoneError(failure)) {
          markExpired();
          return { status: "handled" };
        }
        update({ loading: false, error: { kind: "read", failure } });
        return { status: "handled" };
      })();

      const textPromise = readOutcomePromise.then((outcome) =>
        outcome.status === "ready" ? outcome.secret : null,
      );

      let copied = false;
      try {
        copied = await copySecret(textPromise);
      } catch {
        copied = false;
      }

      const readOutcome = await readOutcomePromise;

      if (
        disposed ||
        session !== sessionGeneration ||
        state.expired ||
        generation !== copyGeneration
      ) {
        return;
      }
      if (readOutcome.status !== "ready") {
        if (state.loading) update({ loading: false });
        return;
      }
      if (!copied) {
        update({ loading: false, error: { kind: "clipboard" } });
        return;
      }
      markCopied(key);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      sessionGeneration += 1;
      clearExpiration();
      clearCopiedReset();
      listeners.clear();
      state = {
        ...state,
        values: null,
        revealedKeys: EMPTY_REVEALED_KEYS,
        copiedKey: null,
        loading: false,
      };
    },
  };
}
