import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { RightPanelMenuItemId } from "./menu.logic";
import { AllMenuItemsHidden, useArrangedSurfaceActions } from "./rightPanelMenu";
import { RightPanelMenuSettingsPanel } from "./RightPanelMenuSettings";

const host = vi.hoisted(() => ({
  role: "off" as "off" | "unknown" | { readonly menu: Record<string, unknown> },
}));

vi.mock("../whiteboard/role", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../whiteboard/role")>()),
  useBoardHostRole: () => host.role,
  useIsBoardHost: () => typeof host.role === "object",
}));

const ACTIONS = (["browser", "diff", "pull-request", "pull-requests", "device"] as const).map(
  (id: RightPanelMenuItemId) => ({ id, shortcut: "", available: true }),
);

function Menu() {
  const actions = useArrangedSurfaceActions(ACTIONS);
  return <output>{`[${actions.map((action) => action.id).join(",")}]`}</output>;
}

describe("useArrangedSurfaceActions", () => {
  it.each<{ name: string; role: typeof host.role; shown: string }>([
    {
      name: "in a browser off a board host, lists every item",
      role: "off",
      shown: ACTIONS.map((a) => a.id).join(","),
    },
    {
      name: "while the role is unknown, hides the default-hidden items",
      role: "unknown",
      shown: "browser",
    },
    {
      name: "on a board host, hides the default-hidden items",
      role: { menu: {} },
      shown: "browser",
    },
    {
      name: "on a board host, shows an item the machine shows",
      role: { menu: { device: { hidden: false } } },
      shown: "browser,device",
    },
  ])("$name", async ({ role, shown }) => {
    host.role = role;
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await using screen = await render(<Menu />);
    await expect.element(screen.getByRole("status")).toHaveTextContent(`[${shown}]`);
  });
});

describe("in the desktop app", () => {
  it("hides the default-hidden items", async () => {
    using _bridge = stubGlobal("desktopBridge", {});
    host.role = "off";
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await using screen = await render(<Menu />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("[browser]");
  });

  it("lists the menu items in Settings without the board host's Whiteboard", async () => {
    using _bridge = stubGlobal("desktopBridge", {});
    host.role = "off";
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await using screen = await render(<RightPanelMenuSettingsPanel />);
    await expect.element(screen.getByLabelText("Diff: shown or hidden")).toBeVisible();
    await expect
      .element(screen.getByLabelText("Whiteboard: shown or hidden"))
      .not.toBeInTheDocument();
  });
});

describe("AllMenuItemsHidden", () => {
  it("links to Settings > Right panel on a board host", async () => {
    host.role = { menu: {} };
    await using screen = await render(<AllMenuItemsHidden in="launcher" />);
    await expect
      .element(screen.getByRole("link", { name: "Settings > Right panel" }))
      .toHaveAttribute("href", "/settings/right-panel");
  });

  it("shows plain text with no settings link while the role is unknown", async () => {
    host.role = "unknown";
    await using screen = await render(<AllMenuItemsHidden in="launcher" />);
    await expect.element(screen.getByText("All items are hidden.")).toBeVisible();
    await expect.element(screen.getByRole("link")).not.toBeInTheDocument();
  });
});
