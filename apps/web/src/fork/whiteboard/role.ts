// The board-host role: the whiteboard's run-t3.sh turns it on only where a hostname opens T3 as
// "app". Off everywhere else (any machine whose config maps no hostname to "app", and every
// non-whiteboard build), where nothing changes.
import { useAtomValue } from "@effect/atom-react";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RightPanelMenuLayer } from "@t3tools/contracts/fork/rightPanelMenu";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPrimaryEnvironmentId, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  environmentServerConfigsAtom,
  primaryServerConfigAtom,
  serverEnvironment,
} from "../../state/server";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { isBoardOffered } from "./boardChannel.logic";
import { isWhiteboardBuild } from "./build";

/** "unknown" until the primary server config arrives; `menu` is the machine's menu defaults. */
export type BoardHostRole = "unknown" | "off" | { readonly menu: RightPanelMenuLayer };

function isPrimaryUnavailable(
  catalog: EnvironmentCatalogState,
  primaryEnvironmentId: EnvironmentId,
  connection: Option.Option<SupervisorConnectionState>,
  configFailed: boolean,
): boolean {
  if (configFailed) return true;
  const entry = catalog.entries.get(primaryEnvironmentId);
  if (!entry?.enabled || entry.unsupportedReason !== undefined) return true;
  if (Option.isNone(connection)) return false;
  const state = connection.value;
  return (
    state.phase === "offline" ||
    state.phase === "blocked" ||
    state.phase === "backoff" ||
    (state.phase === "connecting" && (state.attempt > 1 || state.lastFailure !== null))
  );
}

const boardHostRoleAtom = Atom.make((get): BoardHostRole => {
  if (!isWhiteboardBuild) return "off";
  const config = get(primaryServerConfigAtom);
  if (config !== null) return config.environment.capabilities.whiteboardPanel ?? "off";
  if (!expectsPrimaryEnvironment()) return "off";
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  if (primaryEnvironmentId !== null) {
    const unavailable = isPrimaryUnavailable(
      get(environmentCatalog.catalogValueAtom),
      primaryEnvironmentId,
      AsyncResult.value(get(environmentCatalog.stateAtom(primaryEnvironmentId))),
      AsyncResult.isFailure(
        get(serverEnvironment.configProjection({ environmentId: primaryEnvironmentId, input: {} })),
      ),
    );
    return unavailable ? "off" : "unknown";
  }
  return get(environmentServerConfigsAtom).size > 0 ? "off" : "unknown";
}).pipe(Atom.withLabel("fork-board-host-role"));

export const useBoardHostRole = (): BoardHostRole => useAtomValue(boardHostRoleAtom);

const readBoardHostRole = (): BoardHostRole => appAtomRegistry.get(boardHostRoleAtom);

export const isBoardHost = (role: BoardHostRole): role is { readonly menu: RightPanelMenuLayer } =>
  typeof role === "object";

export const useIsBoardHost = (): boolean => isBoardHost(useBoardHostRole());

/** False inside the board page's chat slot, where the board already sits beside the chat. */
export const isTopWindow = (): boolean => window.parent === window;

const offeredFor = (
  threadRef: ScopedThreadRef | null,
  role: BoardHostRole,
  primaryEnvironmentId: EnvironmentId | null,
) =>
  isBoardOffered({
    boardHost: isBoardHost(role),
    topWindow: isTopWindow(),
    threadEnvironmentId: threadRef?.environmentId ?? null,
    primaryEnvironmentId,
  });

/** Whether this thread can show the shared board in its right panel. */
export const boardOfferedFor = (threadRef: ScopedThreadRef | null) =>
  offeredFor(threadRef, readBoardHostRole(), readPrimaryEnvironmentId());

export const useBoardOfferedFor = (threadRef: ScopedThreadRef | null) =>
  offeredFor(threadRef, useBoardHostRole(), usePrimaryEnvironmentId());
