import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { HOST_MONITOR_WS_METHODS } from "@t3tools/contracts/fork/hostMonitor";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/index.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcQueryAtomFamily } from "../state/runtime.ts";
import { resolveSnapshotReceivedAt, type SnapshotReceipt } from "./hostMonitor.ts";
import type { HostMonitorView } from "./hostMonitorView.ts";

const HOST_MONITOR_POLL_INTERVAL_MS = 2_000;
const EMPTY_INPUT = {} as const;

/** The view when there is nothing to poll: no environment, no permission, or paused. */
export const IDLE_HOST_MONITOR_VIEW_ATOM = Atom.make<HostMonitorView>({
  status: "loading",
  stale: false,
}).pipe(Atom.withLabel("environment-data:host-monitor:idle"));

/** The host monitor view per environment, polled only while something reads it. */
export function createHostMonitorViewAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  const receiptByEnvironment = new Map<EnvironmentId, SnapshotReceipt>();

  const baseSnapshotAtom = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:host-monitor:snapshot",
    tag: HOST_MONITOR_WS_METHODS.getSnapshot,
    staleTimeMs: 0,
    // Stop polling as soon as the page closes or pauses.
    idleTtlMs: 0,
    // Asks only for a sample newer than the shown one; `unchanged` keeps the shown answer as is.
    execute: (_input, _emit, previous) => {
      const shown = Option.getOrNull(previous);
      if (shown?.kind !== "snapshot") {
        return request(HOST_MONITOR_WS_METHODS.getSnapshot, {});
      }
      return request(HOST_MONITOR_WS_METHODS.getSnapshot, {
        sinceVersion: shown.snapshot.version,
      }).pipe(Effect.map((answer) => (answer.kind === "unchanged" ? shown : answer)));
    },
  });

  return Atom.family((environmentId: EnvironmentId) => {
    const base = baseSnapshotAtom({ environmentId, input: EMPTY_INPUT });
    return Atom.transform(base, (get): HostMonitorView => {
      const result = get(base);
      const answer = AsyncResult.getOrElse(result, () => null);
      // Polls again after each answer settles, so a slow host never stacks requests.
      if (!result.waiting && answer?.kind !== "unavailable") {
        // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
        const handle = setTimeout(() => get.refresh(base), HOST_MONITOR_POLL_INTERVAL_MS);
        get.addFinalizer(() => clearTimeout(handle));
      }
      const stale = result._tag === "Failure";
      switch (answer?.kind) {
        case "snapshot": {
          const observedAt =
            result._tag === "Success"
              ? result.timestamp
              : result._tag === "Failure"
                ? (Option.getOrNull(result.previousSuccess)?.timestamp ?? 0)
                : 0;
          const receipt = resolveSnapshotReceivedAt(
            receiptByEnvironment.get(environmentId) ?? null,
            answer.snapshot,
            observedAt,
          );
          receiptByEnvironment.set(environmentId, receipt);
          return {
            status: "ready",
            snapshot: answer.snapshot,
            receivedAt: receipt.receivedAt > 0 ? receipt.receivedAt : observedAt,
            stale,
          };
        }
        case "unavailable":
          return { status: "unavailable", reason: answer.reason, stale };
        case "warmingUp":
          return { status: "warmingUp", stale };
        default:
          return { status: "loading", stale };
      }
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:host-monitor:${environmentId}`));
  });
}
