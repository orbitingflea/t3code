import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  type LocalChange,
  mergeFlag,
  recordFlag,
  resolveEnvironment,
} from "@t3tools/extension-state";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import {
  type PopupConnection,
  PopupOriginApproval,
  type PopupSnapshot,
} from "../shared/PopupRpc.ts";
import { SessionStore } from "./Storage.ts";

// The browser stops the worker whenever it is idle, so everything that must outlive a stop is
// written to extension storage on each change and read back when the worker wakes.

export const PairedEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  accessToken: Schema.String,
  expiresAtMs: Schema.Number,
  enabled: Schema.Boolean,
  /** The environment ended the session. Only pairing again clears it. */
  revoked: Schema.Boolean,
  /**
   * The user lets this environment's agents reach the browser's machine and its network. On
   * from the start only when paired through a loopback address, where the environment looks
   * to be on this machine; the popup shows it, since a forwarded port looks the same.
   */
  localNetwork: Schema.Boolean,
  /** Sites the user answered "always allow" for. */
  allowedOrigins: Schema.Array(Schema.String),
});
export type PairedEnvironment = typeof PairedEnvironment.Type;

export const AgentTab = Schema.Struct({
  tabId: PreviewTabId,
  /** The browser's id for the tab, which another tab may get once the browser restarts. */
  browserTabId: Schema.Int,
  windowId: Schema.Int,
  environmentId: EnvironmentId,
  /** `null` while a tab the user handed over waits for a thread to take it. */
  threadId: Schema.NullOr(ThreadId),
  /** The user's own tab, handed to an agent: letting go of it never closes it. */
  handedOver: Schema.Boolean,
  /** The site the tab showed when it was handed over, which its thread may use unasked. */
  handedOrigin: Schema.optionalKey(Schema.String),
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  /** The page's icon as the browser reports it, for the popup only. */
  favicon: Schema.optionalKey(Schema.String),
  active: Schema.Boolean,
  usedAtMs: Schema.Number,
  /** Known to the badge drawn in this tab, so only it can ask to take the tab back. */
  hudNonce: Schema.String,
  /**
   * The agent asked the user to act in the tab, and does nothing there meanwhile. `returned`
   * once the user handed it back, until the agent hears of it.
   */
  handoff: Schema.optionalKey(Schema.Struct({ reason: Schema.String, returned: Schema.Boolean })),
  /** Why the tab was stopped for good. Its thread closes it and opens another. */
  stopped: Schema.optionalKey(Schema.String),
});
export type AgentTab = typeof AgentTab.Type;

export const PendingApproval = Schema.Struct({
  ...PopupOriginApproval.fields,
  environmentId: EnvironmentId,
});
export type PendingApproval = typeof PendingApproval.Type;

const ThreadAllowance = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  origin: Schema.String,
});

/** Kept for as long as the extension is installed. */
const Paired = Schema.Struct({
  environments: Schema.Array(PairedEnvironment),
  dismissedOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Paired = typeof Paired.Type;

const PairingOffer = Schema.Struct({
  origin: Schema.String,
  tabId: Schema.Int,
  /** The link the tab was opened with, or null to ask the page for one once the user accepts. */
  link: Schema.NullOr(Schema.String),
  failed: Schema.optionalKey(Schema.Boolean),
});
export type PairingOffer = typeof PairingOffer.Type;

/** Kept for one run of the browser: tabs, and the offers and answers that end with them. */
const Agents = Schema.Struct({
  tabs: Schema.Array(AgentTab),
  approvals: Schema.Array(PendingApproval),
  allowances: Schema.Array(ThreadAllowance),
  /** T3 Code pages on another machine that offered to pair, waiting for the user's answer. */
  pairingOffers: Schema.Array(PairingOffer),
  /** Canonical keys of pairing links that already failed during this browser run. */
  failedLinks: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Agents = typeof Agents.Type;

export interface State extends Omit<Agents, "failedLinks"> {
  readonly failedLinks: ReadonlyArray<string>;
  readonly environments: ReadonlyArray<PairedEnvironment>;
  /** The name the user gave this browser, which agents know it by. */
  readonly browserName: string | null;
  /** Origins the user said "not now" to or removed. Only a pairing link asks for them again. */
  readonly dismissedOrigins: ReadonlyArray<string>;
  readonly connections: Readonly<Record<string, PopupConnection>>;
}

const NO_AGENTS: Agents = {
  tabs: [],
  approvals: [],
  allowances: [],
  pairingOffers: [],
  failedLinks: [],
};
const PAIRED_KEY = "state";
const AGENTS_KEY = "agents";
const CLIENT_ID_KEY = "client-id";
const BROWSER_NAME_KEY = "browser-name";

export const toPopupSnapshot = (
  state: State,
  serves: (environment: PairedEnvironment) => boolean,
  /** Whether the tab the user is looking at can be handed to this environment's agents. */
  canHandOver: (environment: PairedEnvironment) => boolean = () => false,
): PopupSnapshot => ({
  browserName: state.browserName,
  pairingOffers: state.pairingOffers.map(({ origin }) => ({ origin })),
  environments: state.environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    enabled: environment.enabled,
    localNetwork: environment.localNetwork,
    allowedOrigins: environment.allowedOrigins,
    connection: environment.revoked
      ? "revoked"
      : serves(environment)
        ? (state.connections[environment.environmentId] ?? "offline")
        : "unsupported",
    canHandOver:
      environment.enabled &&
      state.connections[environment.environmentId] === "connected" &&
      canHandOver(environment),
    tabs: tabSummaries(state, environment.environmentId).map((summary) => {
      const favicon = state.tabs.find((tab) => tab.tabId === summary.tabId)?.favicon;
      return favicon === undefined ? summary : { ...summary, favicon };
    }),
    pendingApprovals: approvalSummaries(state, environment.environmentId),
  })),
});

export const tabSummaries = (state: State, environmentId: EnvironmentId) =>
  state.tabs
    .filter((tab) => tab.environmentId === environmentId)
    .map(({ tabId, threadId, handedOver, url, title, active, handoff }) => ({
      tabId,
      threadId,
      handedOver,
      url,
      title,
      active,
      visible: active,
      ...(handoff === undefined || handoff.returned
        ? {}
        : { controller: "you" as const, handoffReason: handoff.reason }),
    }));

/** Whether the agent is waiting for the user to act in the tab. */
export const withUser = (tab: Pick<AgentTab, "handoff">) =>
  tab.handoff !== undefined && !tab.handoff.returned;

export const approvalSummaries = (state: State, environmentId: EnvironmentId) =>
  state.approvals
    .filter((approval) => approval.environmentId === environmentId)
    .map(({ environmentId: _environmentId, ...approval }) => approval);

export interface RecoveredEnvironment {
  readonly environmentId: EnvironmentId;
  readonly reconnect: boolean;
}

export class WorkerState extends Context.Service<
  WorkerState,
  {
    /** Names this browser to every environment, and stays the same for the extension's life. */
    readonly clientId: string;
    readonly get: Effect.Effect<State>;
    readonly changes: Stream.Stream<State>;
    readonly recovered: Effect.Effect<ReadonlyArray<RecoveredEnvironment>>;
    readonly update: (change: (state: State) => State) => Effect.Effect<void>;
    readonly modify: <A>(change: (state: State) => readonly [A, State]) => Effect.Effect<A>;
  }
>()("@t3tools/browser-extension/background/WorkerState") {}

const retryStorageRead = <A, E extends { readonly _tag: string }>(
  read: () => Effect.Effect<A, E>,
) =>
  Effect.suspend(read).pipe(
    Effect.retry({
      times: 2,
      while: (error) => error._tag === "KeyValueStoreError",
    }),
  );

export const originOf = (url: string) => {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== "null"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
};

export const layer = Layer.effect(
  WorkerState,
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore;
    const paired = KeyValueStore.toSchemaStore(store, Paired);
    const agents = KeyValueStore.toSchemaStore(yield* SessionStore, Agents);
    const random = yield* SecureRandom.SecureRandom;

    // Storage that cannot be read starts the extension over rather than stopping it,
    // without overwriting unreadable persisted identity or pairings.
    const nothingPaired: Paired = { environments: [] };
    const { pairedState, canSavePaired: initialCanSavePaired } = yield* retryStorageRead(() =>
      paired.get(PAIRED_KEY),
    ).pipe(
      Effect.map((stored) => ({
        pairedState: Option.getOrElse(stored, () => nothingPaired),
        canSavePaired: true,
      })),
      Effect.catch((cause) =>
        Effect.as(Effect.logWarning("paired environments could not be read", { cause }), {
          pairedState: nothingPaired,
          canSavePaired: cause._tag !== "KeyValueStoreError",
        }),
      ),
    );
    let canSavePaired = initialCanSavePaired;
    const removedOrigins = new Map<EnvironmentId, Set<string>>();
    const dismissedChanges = new Map<string, LocalChange>();
    const permChanges = new Map<EnvironmentId, Map<string, LocalChange>>();

    const recordFlagIn = (map: Map<string, LocalChange>, key: string, op: "add" | "remove") => {
      map.set(key, recordFlag(map.get(key) ?? "unchanged", op));
    };

    const recordPermChange = (envId: EnvironmentId, origin: string, op: "add" | "remove") => {
      let entries = permChanges.get(envId);
      if (entries === undefined) {
        entries = new Map<string, LocalChange>();
        permChanges.set(envId, entries);
      }
      recordFlagIn(entries, origin, op);
    };

    const recordDegradedTransition = (before: State, after: State) => {
      if (canSavePaired) return;
      const beforeDismissed = new Set(before.dismissedOrigins);
      const afterDismissed = new Set(after.dismissedOrigins);
      for (const origin of afterDismissed) {
        if (!beforeDismissed.has(origin)) recordFlagIn(dismissedChanges, origin, "add");
      }
      for (const origin of beforeDismissed) {
        if (!afterDismissed.has(origin)) recordFlagIn(dismissedChanges, origin, "remove");
      }
      const beforeById = new Map(before.environments.map((env) => [env.environmentId, env]));
      const afterById = new Map(after.environments.map((env) => [env.environmentId, env]));
      for (const [envId, beforeEnv] of beforeById) {
        if (!afterById.has(envId)) {
          const origin = originOf(beforeEnv.httpBaseUrl);
          if (origin !== null) {
            let origins = removedOrigins.get(envId);
            if (origins === undefined) {
              origins = new Set<string>();
              removedOrigins.set(envId, origins);
            }
            origins.add(origin);
          }
          permChanges.delete(envId);
        }
      }
      for (const [envId, afterEnv] of afterById) {
        const afterOrigin = originOf(afterEnv.httpBaseUrl);
        if (afterOrigin !== null) {
          removedOrigins.get(envId)?.delete(afterOrigin);
        }
        const beforeEnv = beforeById.get(envId);
        if (!afterEnv.revoked && (beforeEnv === undefined || beforeEnv.revoked)) {
          if (afterOrigin !== null && !afterDismissed.has(afterOrigin)) {
            recordFlagIn(dismissedChanges, afterOrigin, "remove");
          }
        }
        const beforeAllowed = new Set(beforeEnv?.allowedOrigins ?? []);
        const afterAllowed = new Set(afterEnv.allowedOrigins);
        for (const origin of afterAllowed) {
          if (!beforeAllowed.has(origin)) recordPermChange(envId, origin, "add");
        }
        for (const origin of beforeAllowed) {
          if (!afterAllowed.has(origin)) recordPermChange(envId, origin, "remove");
        }
      }
    };

    const clearRecoveryJournal = () => {
      canSavePaired = true;
      removedOrigins.clear();
      dismissedChanges.clear();
      permChanges.clear();
    };

    const recovered = yield* Deferred.make<ReadonlyArray<RecoveredEnvironment>>();
    if (initialCanSavePaired) {
      yield* Deferred.succeed(recovered, []);
    }
    const { environments, dismissedOrigins = [] } = pairedState;
    const restored = yield* retryStorageRead(() => agents.get(AGENTS_KEY)).pipe(
      Effect.map(Option.getOrElse(() => NO_AGENTS)),
      Effect.catch((cause) =>
        Effect.as(Effect.logWarning("agent tabs could not be read", { cause }), NO_AGENTS),
      ),
    );
    const storedClientId = yield* retryStorageRead(() => store.get(CLIENT_ID_KEY)).pipe(
      Effect.map((value) => ({ value, readFailed: false })),
      Effect.catch((cause) =>
        Effect.as(Effect.logWarning("client id could not be read", { cause }), {
          value: undefined,
          readFailed: true,
        }),
      ),
    );
    const clientId = storedClientId.value ?? `ext-${yield* random.uuidV4()}`;
    if (storedClientId.value === undefined && !storedClientId.readFailed) {
      yield* store.set(CLIENT_ID_KEY, clientId).pipe(Effect.ignore);
    }

    const browserName = yield* retryStorageRead(() => store.get(BROWSER_NAME_KEY)).pipe(
      Effect.catch((cause) =>
        Effect.as(Effect.logWarning("browser name could not be read", { cause }), undefined),
      ),
    );

    const ref = yield* SubscriptionRef.make<State>({
      ...restored,
      failedLinks: restored.failedLinks ?? [],
      environments,
      browserName: browserName ?? null,
      dismissedOrigins,
      connections: {},
    });

    yield* SubscriptionRef.changes(ref).pipe(
      Stream.map((current) => current.browserName),
      Stream.changes,
      Stream.drop(1),
      Stream.runForEach((next) =>
        (next === null ? store.remove(BROWSER_NAME_KEY) : store.set(BROWSER_NAME_KEY, next)).pipe(
          Effect.catch((cause) => Effect.logWarning("browser name could not be saved", { cause })),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    const savePaired = (next: Paired) =>
      paired
        .set(PAIRED_KEY, next)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("paired environments could not be saved", { cause }),
          ),
        );

    yield* SubscriptionRef.changes(ref).pipe(
      Stream.map(({ environments, dismissedOrigins }): Paired => ({
        environments,
        dismissedOrigins,
      })),
      Stream.changesWith(
        (left, right) =>
          left.environments === right.environments &&
          left.dismissedOrigins === right.dismissedOrigins,
      ),
      Stream.drop(1),
      Stream.runForEach((next) =>
        Effect.gen(function* () {
          if (!canSavePaired) {
            const probe = yield* paired.get(PAIRED_KEY).pipe(
              Effect.map((stored) => ({ ok: true as const, stored })),
              Effect.catch((cause) =>
                Effect.as(
                  Effect.logWarning(
                    "paired environments could not be saved after failed startup read",
                    { cause },
                  ),
                  cause._tag === "KeyValueStoreError"
                    ? ({ ok: false as const } as const)
                    : ({ ok: true as const, stored: Option.none<Paired>() } as const),
                ),
              ),
            );
            if (!probe.ok) return;
            if (Option.isSome(probe.stored)) {
              const existing = probe.stored.value;
              const merged = yield* SubscriptionRef.modify(ref, (current) => {
                const currentById = new Map(
                  current.environments.map((env) => [env.environmentId, env]),
                );
                const existingById = new Map(
                  existing.environments.map((env) => [env.environmentId, env]),
                );
                const allIds = [...new Set([...existingById.keys(), ...currentById.keys()])];
                const recoveredEnvironments: Array<RecoveredEnvironment> = [];
                const mergedEnvironments: Array<PairedEnvironment> = [];
                for (const environmentId of allIds) {
                  const stored = existingById.get(environmentId);
                  const inMemory = currentById.get(environmentId);
                  const storedOrigin = stored === undefined ? null : originOf(stored.httpBaseUrl);
                  const inMemoryOrigin =
                    inMemory === undefined ? null : originOf(inMemory.httpBaseUrl);
                  const decision = resolveEnvironment({
                    storedPresent: stored !== undefined,
                    storedValidUrl: storedOrigin !== null,
                    storedActive: stored !== undefined && stored.enabled && !stored.revoked,
                    storedLocalNetwork: stored?.localNetwork ?? false,
                    inMemoryPresent: inMemory !== undefined,
                    inMemoryValidUrl: inMemoryOrigin !== null,
                    inMemoryLocalNetwork: inMemory?.localNetwork ?? false,
                    sameOrigin: storedOrigin !== null && storedOrigin === inMemoryOrigin,
                    removedLocally:
                      storedOrigin !== null &&
                      (removedOrigins.get(environmentId)?.has(storedOrigin) ?? false),
                  });
                  if (decision.action === "connect") {
                    recoveredEnvironments.push({ environmentId, reconnect: false });
                  } else if (decision.action === "reset-and-reconnect") {
                    recoveredEnvironments.push({ environmentId, reconnect: true });
                  }
                  switch (decision.resolution) {
                    case "drop":
                      break;
                    case "keep-stored":
                      if (stored !== undefined) mergedEnvironments.push(stored);
                      break;
                    case "keep-in-memory":
                      if (inMemory !== undefined) mergedEnvironments.push(inMemory);
                      break;
                    case "merge-same-origin":
                      if (stored !== undefined && inMemory !== undefined) {
                        const envPerms = permChanges.get(environmentId);
                        const storedAllowed = new Set(stored.allowedOrigins);
                        const allAllowed = new Set([
                          ...stored.allowedOrigins,
                          ...inMemory.allowedOrigins,
                        ]);
                        mergedEnvironments.push({
                          ...inMemory,
                          localNetwork: decision.localNetwork,
                          allowedOrigins: [...allAllowed].filter((origin) =>
                            mergeFlag(
                              storedAllowed.has(origin),
                              envPerms?.get(origin) ?? "unchanged",
                            ),
                          ),
                        });
                      }
                      break;
                  }
                }
                const storedDismissed = new Set(existing.dismissedOrigins ?? []);
                const allDismissed = new Set([
                  ...storedDismissed,
                  ...current.dismissedOrigins,
                  ...dismissedChanges.keys(),
                ]);
                const mergedDismissed = [...allDismissed].filter((origin) =>
                  mergeFlag(
                    storedDismissed.has(origin),
                    dismissedChanges.get(origin) ?? "unchanged",
                  ),
                );
                clearRecoveryJournal();
                return [
                  {
                    paired: { environments: mergedEnvironments, dismissedOrigins: mergedDismissed },
                    recovered: recoveredEnvironments,
                  },
                  {
                    ...current,
                    environments: mergedEnvironments,
                    dismissedOrigins: mergedDismissed,
                  },
                ] as const;
              });
              yield* Deferred.succeed(recovered, merged.recovered);
              yield* savePaired(merged.paired);
              return;
            }
            clearRecoveryJournal();
            yield* Deferred.succeed(recovered, []);
          }
          yield* savePaired(next);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* SubscriptionRef.changes(ref).pipe(
      Stream.map(({ tabs, approvals, allowances, pairingOffers, failedLinks }): Agents => ({
        tabs,
        approvals,
        allowances,
        pairingOffers,
        failedLinks,
      })),
      Stream.changesWith(
        (left, right) =>
          left.tabs === right.tabs &&
          left.approvals === right.approvals &&
          left.allowances === right.allowances &&
          left.pairingOffers === right.pairingOffers &&
          left.failedLinks === right.failedLinks,
      ),
      Stream.drop(1),
      Stream.runForEach((next) =>
        agents
          .set(AGENTS_KEY, next)
          .pipe(
            Effect.catch((cause) => Effect.logWarning("agent tabs could not be saved", { cause })),
          ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    return WorkerState.of({
      clientId,
      get: SubscriptionRef.get(ref),
      changes: SubscriptionRef.changes(ref),
      recovered: Deferred.await(recovered),
      // Untraced: both are called for every tab event and every request.
      update: Effect.fnUntraced(function* (change) {
        yield* SubscriptionRef.update(ref, (before) => {
          const after = change(before);
          recordDegradedTransition(before, after);
          return after;
        });
      }),
      modify: Effect.fnUntraced(function* (change) {
        return yield* SubscriptionRef.modify(ref, (before) => {
          const [result, after] = change(before);
          recordDegradedTransition(before, after);
          return [result, after] as const;
        });
      }),
    });
  }),
);
