import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { limitSourceFilter, type LimitSourcePresentations } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

export type UsageLimitsEmptyState =
  | { readonly kind: "no-selection" }
  | { readonly kind: "no-limits" }
  | {
      readonly kind: "awaiting-approval";
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly labels: ReadonlyArray<string>;
    }
  | {
      readonly kind: "reconnecting" | "disconnected";
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly labels: ReadonlyArray<string>;
      readonly allSelected: boolean;
      readonly awaitingApprovalIds: ReadonlyArray<EnvironmentId>;
      readonly awaitingApprovalLabels: ReadonlyArray<string>;
    };

/** Classifies why a Limits view has no limit cards so unreachable hosts show status and retry. */
export function usageLimitsEmptyState(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection: {
        readonly phase: EnvironmentPresentation["connection"]["phase"];
        readonly awaitingApproval?: EnvironmentPresentation["connection"]["awaitingApproval"];
      };
      readonly entry: {
        readonly enabled?: boolean;
        readonly target: { readonly label: string };
      };
    }
  >,
): UsageLimitsEmptyState {
  const active = [...presentations].filter(
    ([, presentation]) => presentation.entry.enabled !== false,
  );
  if (active.length === 0) return { kind: "no-selection" };
  const awaitingApproval: Array<{ readonly id: EnvironmentId; readonly label: string }> = [];
  const retryable: Array<{
    readonly id: EnvironmentId;
    readonly label: string;
    readonly reconnecting: boolean;
  }> = [];
  for (const [id, presentation] of active) {
    const phase = presentation.connection.phase;
    if (phase === "connected") continue;
    if (presentation.connection.awaitingApproval === true) {
      awaitingApproval.push({ id, label: presentation.entry.target.label });
      continue;
    }
    retryable.push({
      id,
      label: presentation.entry.target.label,
      reconnecting: phase === "connecting" || phase === "reconnecting",
    });
  }
  if (retryable.length === 0 && awaitingApproval.length === 0) return { kind: "no-limits" };
  if (retryable.length === 0) {
    return {
      kind: "awaiting-approval",
      environmentIds: awaitingApproval.map((entry) => entry.id),
      labels: awaitingApproval.map((entry) => entry.label),
    };
  }
  return {
    kind: retryable.every((entry) => entry.reconnecting) ? "reconnecting" : "disconnected",
    environmentIds: retryable.map((entry) => entry.id),
    labels: retryable.map((entry) => entry.label),
    allSelected: retryable.length === active.length,
    awaitingApprovalIds: awaitingApproval.map((entry) => entry.id),
    awaitingApprovalLabels: awaitingApproval.map((entry) => entry.label),
  };
}

/** Refreshes one shown environment's limits, without the sources another shown one answers for. */
export function limitsRefreshInput(
  presentations: LimitSourcePresentations,
  environmentId: EnvironmentId,
  automatic = false,
) {
  const sources = presentations.get(environmentId)?.serverConfig?.usageLimitSources ?? [];
  const isSelected = limitSourceFilter(presentations);
  const skipLimitSourceIds = sources
    .filter((source) => !isSelected(source))
    .map((source) => source.id)
    .sort();
  const skipLimitSources = sources.length > 0 && skipLimitSourceIds.length === sources.length;
  return {
    limitsOnly: true,
    fresh: !automatic,
    skipLimitSources,
    ...(!skipLimitSources && skipLimitSourceIds.length > 0 ? { skipLimitSourceIds } : {}),
  };
}

/**
 * Changes when an automatic refresh is due: another environment connected, or one that left its
 * limit sources to another environment now has to read them itself.
 */
export function limitsRefreshKey(presentations: LimitSourcePresentations): string {
  const connected = [...presentations]
    .filter(
      ([, { connection, serverConfig }]) =>
        connection?.phase === "connected" && serverConfig !== null,
    )
    .map(([id]) => {
      const { skipLimitSources, skipLimitSourceIds } = limitsRefreshInput(presentations, id);
      return [id, skipLimitSources, skipLimitSourceIds ?? []] as const;
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return connected.length === 0 ? "" : JSON.stringify(connected);
}

export function limitsRefreshKeyIds(key: string): EnvironmentId[] {
  return (JSON.parse(key) as [EnvironmentId, ...unknown[]][]).map(([id]) => id);
}

type LimitsRefreshInput = ReturnType<typeof limitsRefreshInput>;

// A refresh covers another only if every source the target wants to read was also read by it.
function coversLimitsRefresh(target: LimitsRefreshInput, candidate: LimitsRefreshInput): boolean {
  if (target.skipLimitSources) return true;
  if (candidate.skipLimitSources) return false;
  const targetSkipped = new Set(target.skipLimitSourceIds ?? []);
  return (candidate.skipLimitSourceIds ?? []).every((id) => targetSkipped.has(id));
}

function mergeSkippedLimitsRefresh(
  previous: LimitsRefreshInput,
  next: LimitsRefreshInput,
): LimitsRefreshInput {
  if (previous.skipLimitSources) return previous;
  if (next.skipLimitSources) return next;
  const skipped = [
    ...new Set([...(previous.skipLimitSourceIds ?? []), ...(next.skipLimitSourceIds ?? [])]),
  ].sort();
  return skipped.length > 0 ? { ...previous, skipLimitSourceIds: skipped } : previous;
}

const limitsRefreshCooldowns = new Map<
  EnvironmentId,
  { readonly until: number; readonly input: LimitsRefreshInput }
>();
const limitsRefreshes = new Map<
  EnvironmentId,
  {
    readonly done: Promise<unknown>;
    readonly input: LimitsRefreshInput;
    cooldownInput: LimitsRefreshInput;
  }
>();

export async function refreshUsageLimits<A>(
  presentations: LimitSourcePresentations,
  environmentId: EnvironmentId,
  refresh: (input: LimitsRefreshInput) => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const input = limitsRefreshInput(presentations, environmentId, automatic);
  const pending = limitsRefreshes.get(environmentId);
  if (
    pending !== undefined &&
    coversLimitsRefresh(input, pending.input) &&
    (automatic || pending.input.fresh)
  ) {
    if (automatic && !coversLimitsRefresh(pending.cooldownInput, input)) {
      pending.cooldownInput = mergeSkippedLimitsRefresh(pending.cooldownInput, input);
    }
    return automatic ? undefined : ((await pending.done) as A);
  }
  const cooldown = limitsRefreshCooldowns.get(environmentId);
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  const now = Date.now();
  if (automatic && cooldown && coversLimitsRefresh(input, cooldown.input) && now < cooldown.until) {
    // Narrow the cooldown when sources become covered so losing coverage retries immediately.
    if (!coversLimitsRefresh(cooldown.input, input)) {
      limitsRefreshCooldowns.set(environmentId, { until: cooldown.until, input });
    }
    return;
  }
  // A manual refresh asks providers to read again, so it runs after an automatic one, not with it.
  const entry = {
    done: (pending?.done.catch(() => undefined) ?? Promise.resolve()).then(() => refresh(input)),
    input,
    cooldownInput: input,
  };
  limitsRefreshes.set(environmentId, entry);
  try {
    return await entry.done;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
    // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
    const until = Date.now() + 5 * 60_000;
    limitsRefreshCooldowns.set(environmentId, { until, input: entry.cooldownInput });
  }
}

/**
 * Rescans the window in each environment after asking it for new rates. Reads of that window
 * wait for the rates, so a view mounted meanwhile neither asks early nor reuses a recent scan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: {
    readonly presentationAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  };
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map((environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      return server.holdUsageSummary(registry, target, async (ready) => {
        const query = server.usageSummary(target);
        const presentation = presentations.presentationAtom(environmentId);
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const ratesResult = await runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          );
          const sessionUnavailable =
            ratesResult._tag === "Failure" &&
            isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
          const forced = !sessionUnavailable && !controller.signal.aborted;
          // Restart a read mounted meanwhile while it still waits, so it never asks the server.
          registry.refresh(query);
          ready(forced);
          if (!forced) return;
          await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
        } finally {
          unsubscribe();
        }
      });
    }),
  );
}
