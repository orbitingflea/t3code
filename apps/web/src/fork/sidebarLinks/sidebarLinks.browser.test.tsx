import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { SidebarNavigationSettings } from "../../components/settings/SidebarNavigationSettings";
import { SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import { Sidebar, SidebarProvider } from "../../components/ui/sidebar";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { NAVIGATION_ENTRIES_RESET_LABEL } from "../forkCopy";
import { DEFAULTS_REPLACED_STORAGE_KEY } from "./navigationEntries";

const HIDDEN_ENTRIES_STORAGE_KEY = "t3code.hiddenNavigationEntries";
const LINKS = ["Pull requests", "Issues", "Usage", "System"];

const host = vi.hoisted(() => ({ role: "off" as "off" | "unknown" | { readonly menu: object } }));

vi.mock("../whiteboard/role", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../whiteboard/role")>()),
  useBoardHostRole: () => host.role,
  useIsBoardHost: () => typeof host.role === "object",
}));
vi.mock("../../state/environments", { spy: true });

function setup(role: typeof host.role, saved: Readonly<Record<string, string>> = {}) {
  host.role = role;
  vi.mocked(usePullRequestsSupported).mockReturnValue(true);
  vi.mocked(useIssuesSupported).mockReturnValue(true);
  const clear = () => {
    removeLocalStorageItem(DEFAULTS_REPLACED_STORAGE_KEY);
    removeLocalStorageItem(HIDDEN_ENTRIES_STORAGE_KEY);
  };
  clear();
  for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
  return { [Symbol.dispose]: clear };
}

const renderSidebarAndSetting = () =>
  render(
    <SidebarProvider>
      <Sidebar collapsible="none">
        <SidebarChromeFooter isElectron={false} />
      </Sidebar>
      <SidebarNavigationSettings />
    </SidebarProvider>,
  );

async function expectLinks(shown: ReadonlyArray<string>) {
  await expect
    .element(
      page.getByRole("button", {
        name: `Navigation entries: ${shown.length} of ${LINKS.length} on`,
      }),
    )
    .toBeVisible();
  for (const name of LINKS) {
    const link = expect.element(page.getByRole("button", { name, exact: true }));
    await (shown.includes(name) ? link.toBeVisible() : link.not.toBeInTheDocument());
  }
}

const toggle = async (name: string) => {
  await userEvent.click(page.getByRole("button", { name: /^Navigation entries:/ }));
  const item = page.getByRole("menuitemcheckbox", { name });
  await userEvent.click(item);
  await userEvent.keyboard("{Escape}");
  await expect.element(item).not.toBeInTheDocument();
};

describe("sidebar links", () => {
  it.each([
    { place: "on a board host", role: { menu: {} }, bridge: undefined },
    { place: "in the desktop app", role: "off" as const, bridge: {} },
  ])(
    "hide Pull requests and Issues $place until Navigation entries shows them",
    async ({ role, bridge }) => {
      using _bridge = stubGlobal("desktopBridge", bridge);
      using _storage = setup(role);
      await using _screen = await renderSidebarAndSetting();
      const reset = page.getByRole("button", { name: NAVIGATION_ENTRIES_RESET_LABEL });

      await expectLinks(["Usage", "System"]);
      await expect.element(reset).not.toBeInTheDocument();

      await toggle("Issues");
      await expectLinks(["Issues", "Usage", "System"]);
      await toggle("System");
      await expectLinks(["Issues", "Usage"]);

      await userEvent.click(reset);
      await expectLinks(["Usage", "System"]);
      await expect.element(reset).not.toBeInTheDocument();
    },
  );

  it.each([
    { shownSwitch: "true", hidden: undefined, shown: LINKS },
    { shownSwitch: "true", hidden: '["issues"]', shown: ["Pull requests", "Usage", "System"] },
    { shownSwitch: "false", hidden: undefined, shown: ["Usage", "System"] },
    { shownSwitch: undefined, hidden: '["usage"]', shown: ["System"] },
  ])(
    "keep choices saved by the former switch ($shownSwitch) and hidden entries ($hidden)",
    async ({ shownSwitch, hidden, shown }) => {
      using _storage = setup(
        { menu: {} },
        {
          ...(shownSwitch && { [DEFAULTS_REPLACED_STORAGE_KEY]: shownSwitch }),
          ...(hidden && { [HIDDEN_ENTRIES_STORAGE_KEY]: hidden }),
        },
      );
      await using _screen = await renderSidebarAndSetting();
      await expectLinks(shown);
    },
  );

  it("all show in a browser off a board host", async () => {
    using _storage = setup("off");
    await using _screen = await renderSidebarAndSetting();
    await expectLinks(LINKS);
  });
});
