import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  ConnectionCatalogEntry,
  SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { RightPanelMenuItemId } from "../rightPanelMenu/menu.logic";
import { useArrangedSurfaceActions } from "../rightPanelMenu/rightPanelMenu";
import { useSidebarUtilityLinks } from "../sidebarLinks/sidebarLinks";
import { useShowTerminalDrawerButton } from "../terminalDrawerButton/terminalDrawerButton";
import { useBoardHostRole } from "./role";

const PRIMARY_ID = EnvironmentId.make("env-primary");
const SECONDARY_ID = EnvironmentId.make("env-secondary");

const harness = await vi.hoisted(async () => {
  const { AsyncResult: Result, Atom: ReactivityAtom } = await import("effect/reactivity");
  const primaryConfigAtom = ReactivityAtom.make<ServerConfig | null>(null);
  const primaryEnvironmentIdAtom = ReactivityAtom.make<EnvironmentId | null>(null);
  const serverConfigsAtom = ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map(),
  );
  const catalogValueAtom = ReactivityAtom.make<{
    readonly isReady: boolean;
    readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  }>({ isReady: true, entries: new Map() });
  const connectionStateAtom = ReactivityAtom.make<
    AsyncResult.AsyncResult<SupervisorConnectionState, never>
  >(Result.initial());
  const configProjectionAtom = ReactivityAtom.make<AsyncResult.AsyncResult<unknown, unknown>>(
    Result.initial(),
  );
  let expectsPrimary = true;
  return {
    primaryConfigAtom,
    primaryEnvironmentIdAtom,
    serverConfigsAtom,
    catalogValueAtom,
    connectionStateAtom,
    configProjectionAtom,
    get expectsPrimary() {
      return expectsPrimary;
    },
    set expectsPrimary(value: boolean) {
      expectsPrimary = value;
    },
  };
});

vi.mock("./build", () => ({ isWhiteboardBuild: true }));
vi.mock("../../state/primaryEnvironment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/primaryEnvironment")>()),
  primaryEnvironmentIdAtom: harness.primaryEnvironmentIdAtom,
}));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    primaryServerConfigAtom: harness.primaryConfigAtom,
    environmentServerConfigsAtom: harness.serverConfigsAtom,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configProjection: () => harness.configProjectionAtom,
    },
  };
});
vi.mock("../../connection/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../connection/catalog")>();
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: harness.catalogValueAtom,
      stateAtom: () => harness.connectionStateAtom,
    },
  };
});
vi.mock("../../state/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/shell")>()),
  expectsPrimaryEnvironment: () => harness.expectsPrimary,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  readPrimaryEnvironmentId: () => appAtomRegistry.get(harness.primaryEnvironmentIdAtom),
  usePrimaryEnvironmentId: () => appAtomRegistry.get(harness.primaryEnvironmentIdAtom),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));

const ACTIONS = (["browser", "diff", "pull-request", "pull-requests", "device"] as const).map(
  (id: RightPanelMenuItemId) => ({ id, shortcut: "", available: true }),
);

function boardHostConfig(whiteboardPanel?: { readonly menu: Record<string, unknown> }) {
  return {
    environment: {
      capabilities: whiteboardPanel ? { whiteboardPanel } : {},
    },
  } as unknown as ServerConfig;
}

function catalogEntry(
  environmentId: EnvironmentId,
  enabled = true,
  unsupportedReason?: string,
): ConnectionCatalogEntry {
  return {
    environmentId,
    enabled,
    ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
  } as unknown as ConnectionCatalogEntry;
}

function Probe() {
  const role = useBoardHostRole();
  const actions = useArrangedSurfaceActions(ACTIONS);
  const links = useSidebarUtilityLinks();
  const terminal = useShowTerminalDrawerButton();
  return (
    <output>
      {JSON.stringify({
        role: typeof role === "object" ? "host" : role,
        actions: actions.map((action) => action.id),
        pullRequests: links.pullRequests,
        issues: links.issues,
        terminal,
      })}
    </output>
  );
}

describe("boardHostRoleAtom when primary server config is unavailable", () => {
  it("falls back to off when primary is unreachable or missing while a secondary environment works, without flashing on initial connect", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    harness.expectsPrimary = true;
    appAtomRegistry.set(harness.primaryConfigAtom, null);
    appAtomRegistry.set(harness.primaryEnvironmentIdAtom, PRIMARY_ID);
    appAtomRegistry.set(harness.serverConfigsAtom, new Map());
    appAtomRegistry.set(harness.catalogValueAtom, {
      isReady: true,
      entries: new Map([[PRIMARY_ID, catalogEntry(PRIMARY_ID, true)]]),
    });
    appAtomRegistry.set(
      harness.connectionStateAtom,
      AsyncResult.success({
        phase: "connecting",
        attempt: 1,
        desired: true,
        lastFailure: null,
      } as unknown as SupervisorConnectionState),
    );
    appAtomRegistry.set(harness.configProjectionAtom, AsyncResult.initial());

    await using screen = await render(
      <AppAtomRegistryProvider>
        <Probe />
      </AppAtomRegistryProvider>,
      { router: false },
    );

    const status = screen.getByRole("status");

    // 1. Initial healthy connect stays "unknown" so default-hidden controls do not flash.
    await expect.element(status).toHaveTextContent(
      JSON.stringify({
        role: "unknown",
        actions: ["browser"],
        pullRequests: false,
        issues: false,
        terminal: false,
      }),
    );

    // 2. Primary enters backoff while a secondary environment is working: fall back to "off".
    appAtomRegistry.set(harness.serverConfigsAtom, new Map([[SECONDARY_ID, boardHostConfig()]]));
    appAtomRegistry.set(
      harness.connectionStateAtom,
      AsyncResult.success({
        phase: "backoff",
        attempt: 1,
        desired: true,
        lastFailure: { message: "offline" },
      } as unknown as SupervisorConnectionState),
    );
    await expect.element(status).toHaveTextContent(
      JSON.stringify({
        role: "off",
        actions: ["browser", "diff", "pull-request", "pull-requests", "device"],
        pullRequests: true,
        issues: true,
        terminal: true,
      }),
    );

    // 3. Primary not discovered at all while a secondary environment is working: stays "off".
    appAtomRegistry.set(harness.primaryEnvironmentIdAtom, null);
    appAtomRegistry.set(harness.catalogValueAtom, { isReady: true, entries: new Map() });
    await expect.element(status).toHaveTextContent(
      JSON.stringify({
        role: "off",
        actions: ["browser", "diff", "pull-request", "pull-requests", "device"],
        pullRequests: true,
        issues: true,
        terminal: true,
      }),
    );

    // 4. Primary later reconnects and delivers board-host config: switches to host role.
    appAtomRegistry.set(harness.primaryEnvironmentIdAtom, PRIMARY_ID);
    appAtomRegistry.set(harness.primaryConfigAtom, boardHostConfig({ menu: {} }));
    await expect.element(status).toHaveTextContent(
      JSON.stringify({
        role: "host",
        actions: ["browser"],
        pullRequests: false,
        issues: false,
        terminal: false,
      }),
    );
  });
});
