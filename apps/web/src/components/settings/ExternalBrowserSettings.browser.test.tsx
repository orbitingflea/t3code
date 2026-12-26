import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BrowserImportSource } from "@t3tools/contracts/browserImport";
import type { ExternalBrowserHostSummary } from "@t3tools/contracts/externalBrowser";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  ExternalBrowserInstallMenuView,
  OtherWaysToPair,
  YourBrowsersView,
} from "./ExternalBrowserSettings";
import { groupBrowsers, type PairingEnvironment } from "./PairBrowserDialog";

describe("ExternalBrowserInstallMenuView", () => {
  it("gives a remote environment a command to run on the browser's machine", async () => {
    const onInstall = vi.fn();
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="https://devbox.tailnet.ts.net:3773"
        canInstall
        onInstall={onInstall}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    const copy = screen.getByRole("button", { name: "Copy command" });
    await expect.element(copy).toBeVisible();
    expect(copy.element().parentElement?.textContent).toBe(
      "$curl -fsSL https://devbox.tailnet.ts.net:3773/api/preview/external/extension/install-firefox.sh | sh",
    );
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("gives a browser on Windows the .zip and the steps instead of a shell command", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="https://example.com:3773"
        canInstall
        onInstall={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await expect.element(screen.getByRole("menuitem", { name: "Firefox" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Safari" }).query()).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "Chromium" }));

    await expect
      .element(screen.getByRole("link", { name: "Download the .zip" }))
      .toHaveAttribute(
        "href",
        "https://example.com:3773/api/preview/external/extension/chromium.zip",
      );
    await expect.element(screen.getByText(/^Unzip the download/)).toBeVisible();
    await expect.element(screen.getByText(/pick the unzipped folder\.$/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });

  it("sends Safari to its settings when the Mac app carries the extension", async () => {
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local
        httpBaseUrl="http://127.0.0.1:3773"
        canInstall
        onInstall={async () => ({
          status: "installed",
          directory: "/Applications/T3 Code.app/Contents/PlugIns/T3SafariExtension.appex",
          inApp: true,
        })}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Safari" }));

    await expect
      .element(screen.getByText(/^Open Safari > Settings > Extensions and turn on T3 Code\./))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });

  it("offers no command to pipe into a shell over an unencrypted connection", async () => {
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="http://192.168.1.20:3773"
        canInstall
        onInstall={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    await expect.element(screen.getByRole("link", { name: "Download the .zip" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });
});

const local = EnvironmentId.make("env-local");
const nucbox = EnvironmentId.make("env-nucbox");
const cups = EnvironmentId.make("env-cups");

const source = (id: BrowserImportSource["id"], name: string): BrowserImportSource => ({
  id,
  name,
  profiles: [],
});

const host = (
  clientId: string,
  fields: Partial<ExternalBrowserHostSummary> = {},
): ExternalBrowserHostSummary => ({
  clientId,
  sessionId: `session-${clientId}`,
  label: "Helium",
  browserName: "Helium",
  os: "macOS",
  loopbackShared: false,
  connectedAt: "2026-12-14T00:00:00.000Z",
  tabs: [],
  pendingApprovals: [],
  ...fields,
});

const environments: ReadonlyArray<PairingEnvironment> = [
  {
    environmentId: local,
    label: "Julius's MacBook Pro",
    local: true,
    blocked: null,
    canRevoke: true,
  },
  { environmentId: nucbox, label: "nucbox-1", local: false, blocked: null, canRevoke: true },
  { environmentId: cups, label: "cups", local: false, blocked: null, canRevoke: true },
];

const browsers = groupBrowsers(
  [source("helium", "Helium"), source("safari", "Safari")],
  [
    { environmentId: local, local: true, hosts: [host("a", { loopbackShared: true })] },
    {
      environmentId: nucbox,
      local: false,
      hosts: [host("b"), host("c", { label: "Work laptop", browserName: "Chrome", os: "Windows" })],
    },
    {
      environmentId: cups,
      local: false,
      hosts: [host("d", { label: "Work laptop", browserName: "Chrome", os: "Windows" })],
    },
  ],
);

function yourBrowsers(list = browsers, onDisconnect: () => Promise<void> = vi.fn()) {
  return (
    <YourBrowsersView
      browsers={list}
      environments={environments}
      launchable
      loading={false}
      canInstall
      onInstall={vi.fn()}
      onPair={vi.fn()}
      onDisconnect={onDisconnect}
      renderPairingLink={() => <button type="button">Copy pairing link</button>}
      renderOtherWays={() => null}
    />
  );
}

const renderView = (props: { readonly onDisconnect?: () => Promise<void> } = {}) =>
  render(yourBrowsers(browsers, props.onDisconnect));

describe("YourBrowsersView", () => {
  it("lists each browser once, with this computer's and every environment's connections", async () => {
    await using screen = await renderView();

    const rows = screen.getByRole("list", { name: "Your browsers" }).getByRole("listitem");
    await expect
      .element(rows.nth(0))
      .toMatchTextContent("Connected to Julius's MacBook Pro and 1 more");
    await expect.element(rows.nth(1)).toMatchTextContent("Safari");
    await expect.element(rows.nth(1)).toMatchTextContent("Not paired yet.");
    await expect.element(rows.nth(2)).toMatchTextContent("Chrome· Work laptop");
    await expect.element(rows.nth(2)).toMatchTextContent("Connected to nucbox-1 and 1 more");
    expect(rows.elements()).toHaveLength(3);
  });

  it("manages a browser's environments in its dialog", async () => {
    const onDisconnect = vi.fn(async () => {});
    await using screen = await renderView({ onDisconnect });

    await userEvent.click(screen.getByRole("button", { name: "Manage" }).first());
    const dialog = page.getByRole("dialog", { name: "Manage Helium" });
    const rows = dialog.getByRole("list", { name: "Environments" }).getByRole("listitem");
    expect(rows.elements()).toHaveLength(3);
    await expect.element(rows.nth(2)).toMatchTextContent("cups");
    // Already paired somewhere, so another environment is the user's pick, not a default.
    await expect.element(rows.nth(2).getByRole("checkbox")).not.toBeChecked();

    await userEvent.click(rows.nth(1).getByRole("button", { name: "Disconnect" }));
    expect(onDisconnect).toHaveBeenCalledWith({ environmentId: nucbox, host: host("b") });
  });

  it("offers a pairing link per environment for a browser on another machine", async () => {
    await using screen = await renderView();

    await userEvent.click(screen.getByRole("button", { name: "Manage" }).last());
    const dialog = page.getByRole("dialog", { name: "Manage Chrome · Work laptop" });
    const rows = dialog.getByRole("list", { name: "Environments" }).getByRole("listitem");
    await expect
      .element(rows.nth(0).getByRole("button", { name: "Copy pairing link" }))
      .toBeVisible();
    await expect.element(rows.nth(1).getByRole("button", { name: "Disconnect" })).toBeVisible();
  });

  it("keeps a renamed local browser matched to its installed app across environments", async () => {
    const renamed = groupBrowsers(
      [source("chrome", "Chrome")],
      [
        {
          environmentId: local,
          local: true,
          hosts: [
            host("local-work", {
              browserId: "browser-work",
              label: "Work on macOS",
              browserName: "Work",
              appName: "Google Chrome",
              loopbackShared: true,
            }),
          ],
        },
        {
          environmentId: nucbox,
          local: false,
          hosts: [
            host("remote-work", {
              browserId: "browser-work",
              label: "Work on macOS",
              browserName: "Work",
              appName: "Chrome",
            }),
          ],
        },
      ],
    );

    await using screen = await render(
      <YourBrowsersView
        browsers={renamed}
        environments={environments}
        launchable
        loading={false}
        canInstall
        onInstall={vi.fn()}
        onPair={vi.fn()}
        onDisconnect={vi.fn()}
        renderPairingLink={() => <button type="button">Copy pairing link</button>}
        renderOtherWays={() => null}
      />,
    );

    const rows = screen.getByRole("list", { name: "Your browsers" }).getByRole("listitem");
    expect(rows.elements()).toHaveLength(1);
    await expect.element(rows.nth(0)).toMatchTextContent("Chrome");
    await expect
      .element(rows.nth(0))
      .toMatchTextContent("Connected to Julius's MacBook Pro and 1 more");

    await userEvent.click(screen.getByRole("button", { name: "Manage" }));
    const dialog = page.getByRole("dialog", { name: "Manage Chrome" });
    await expect.element(dialog.getByRole("button", { name: "Pair" })).toBeVisible();
    expect(dialog.getByRole("button", { name: "Copy pairing link" }).query()).toBeNull();
  });

  it("does not claim another computer's remote browser when the local browser is unpaired", async () => {
    const remoteChrome = host("remote-other", {
      browserId: "browser-other",
      label: "Chrome on macOS",
      browserName: "Chrome",
      appName: "Chrome",
    });
    const remoteLegacyChrome = host("remote-legacy", {
      label: "Chrome on Linux",
      browserName: "Chrome",
      os: "Linux",
    });
    const grouped = groupBrowsers(
      [source("chrome", "Chrome")],
      [
        { environmentId: local, local: true, hosts: [] },
        { environmentId: nucbox, local: false, hosts: [remoteChrome] },
        { environmentId: cups, local: false, hosts: [remoteLegacyChrome] },
      ],
    );

    await using screen = await render(
      <YourBrowsersView
        browsers={grouped}
        environments={environments}
        launchable
        loading={false}
        canInstall
        onInstall={vi.fn()}
        onPair={vi.fn()}
        onDisconnect={vi.fn()}
        renderPairingLink={() => <button type="button">Copy pairing link</button>}
        renderOtherWays={() => null}
      />,
    );

    const rows = screen.getByRole("list", { name: "Your browsers" }).getByRole("listitem");
    expect(rows.elements()).toHaveLength(3);
    await expect.element(rows.nth(0)).toMatchTextContent("Chrome");
    await expect.element(rows.nth(0)).toMatchTextContent("Not paired yet.");
    await expect.element(rows.nth(1)).toMatchTextContent("Connected to nucbox-1");
    await expect.element(rows.nth(2)).toMatchTextContent("Connected to cups");

    await userEvent.click(rows.nth(0).getByRole("button", { name: "Set up" }));
    const dialog = page.getByRole("dialog", { name: "Set up Chrome" });
    const envRows = dialog.getByRole("list", { name: "Environments" }).getByRole("listitem");
    await expect.element(envRows.nth(1).getByRole("checkbox")).toBeEnabled();
    await expect.element(envRows.nth(2).getByRole("checkbox")).toBeEnabled();
    expect(dialog.getByRole("button", { name: "Disconnect" }).query()).toBeNull();
  });

  it("matches a local fork to its remote connection and separates distinct remote browsers by browserId", () => {
    const grouped = groupBrowsers(
      [source("chrome", "Chrome"), source("helium", "Helium")],
      [
        {
          environmentId: local,
          local: true,
          hosts: [
            host("local-helium", {
              browserId: "browser-helium",
              label: "Helium on macOS",
              browserName: "Helium",
              appName: "Helium",
              loopbackShared: true,
            }),
          ],
        },
        {
          environmentId: nucbox,
          local: false,
          hosts: [
            host("remote-helium", {
              browserId: "browser-helium",
              label: "Chrome on macOS",
              browserName: "Chrome",
              appName: "Chrome",
            }),
            host("other-a", {
              browserId: "browser-other-a",
              label: "Chrome on macOS",
              browserName: "Chrome",
              appName: "Chrome",
            }),
          ],
        },
        {
          environmentId: cups,
          local: false,
          hosts: [
            host("other-b", {
              browserId: "browser-other-b",
              label: "Chrome on macOS",
              browserName: "Chrome",
              appName: "Chrome",
            }),
          ],
        },
      ],
    );

    expect(
      grouped.map((entry) => ({
        name: entry.name,
        local: entry.source !== null,
        environments: entry.connections.map((connection) => connection.environmentId),
      })),
    ).toEqual([
      { name: "Chrome", local: true, environments: [] },
      { name: "Helium", local: true, environments: [local, nucbox] },
      { name: "Chrome", local: false, environments: [nucbox] },
      { name: "Chrome", local: false, environments: [cups] },
    ]);
  });

  it("honors a user-chosen browser name over the extension's user-agent guess when process lookup fails", () => {
    const grouped = groupBrowsers(
      [source("chrome", "Chrome"), source("helium", "Helium")],
      [
        {
          environmentId: local,
          local: true,
          hosts: [
            host("local-helium", {
              browserId: "browser-helium",
              label: "Helium on macOS",
              browserName: "Helium",
              appName: "Chrome",
              loopbackShared: true,
            }),
          ],
        },
        {
          environmentId: nucbox,
          local: false,
          hosts: [
            host("remote-helium", {
              browserId: "browser-helium",
              label: "Helium on macOS",
              browserName: "Helium",
              appName: "Chrome",
            }),
          ],
        },
      ],
    );

    expect(
      grouped.map((entry) => ({
        name: entry.name,
        local: entry.source !== null,
        environments: entry.connections.map((connection) => connection.environmentId),
      })),
    ).toEqual([
      { name: "Chrome", local: true, environments: [] },
      { name: "Helium", local: true, environments: [local, nucbox] },
    ]);
  });

  it("prefers appName over overlapping custom names and never guesses ids across hosts", () => {
    const envsOf = (list: ReturnType<typeof groupBrowsers>) =>
      list.map((e) => [e.name, e.connections.map((c) => c.environmentId)]);
    const env = (environmentId: EnvironmentId, ...hosts: Array<ExternalBrowserHostSummary>) => ({
      environmentId,
      local: environmentId === local,
      hosts,
    });
    const chrome = { browserId: "bc", browserName: "Research", appName: "Google Chrome" };
    const helium = { browserId: "bh", browserName: "Personal Chrome", appName: "Helium" };
    const localRenamed = env(
      local,
      host("lc", { ...chrome, loopbackShared: true }),
      host("lh", { ...helium, loopbackShared: true }),
    );
    const remoteRenamed = env(nucbox, host("rc", chrome), host("rh", helium));
    expect(
      envsOf(
        groupBrowsers(
          [source("chrome", "Chrome"), source("arc", "Arc"), source("helium", "Helium")],
          [localRenamed, remoteRenamed],
        ),
      ),
    ).toEqual([
      ["Chrome", [local, nucbox]],
      ["Arc", []],
      ["Helium", [local, nucbox]],
    ]);

    const localB1 = env(local, host("lh", { browserId: "b1", loopbackShared: true }));
    const forwarded = env(
      nucbox,
      host("rf", {
        browserId: "b1",
        label: "Chrome on macOS",
        browserName: "Chrome",
        loopbackShared: true,
      }),
    );
    expect(envsOf(groupBrowsers([source("helium", "Helium")], [localB1, forwarded]))).toEqual([
      ["Helium", [local, nucbox]],
    ]);

    const work = { label: "Work laptop", browserName: "Chrome", os: "Windows" };
    const updated = env(nucbox, host("u", { browserId: "bw", ...work }));
    const legacy = env(cups, host("o", work));
    const alone = groupBrowsers([], [legacy]);
    const withUpdated = groupBrowsers([], [legacy, updated]);
    expect(envsOf(withUpdated)).toEqual([
      ["Chrome", [cups]],
      ["Chrome", [nucbox]],
    ]);
    expect(withUpdated[0]?.key).toBe(alone[0]?.key);
    expect(withUpdated[1]?.key).toBe("host:bw");

    const oneId = env(nucbox, host("a", { browserId: "b1", ...work }));
    const mixedLocal = groupBrowsers([source("helium", "Helium")], [localB1, oneId, legacy]);
    expect(envsOf(mixedLocal)).toEqual([
      ["Helium", [local, nucbox]],
      ["Chrome", [cups]],
    ]);
    expect(mixedLocal[1]?.key).toBe(alone[0]?.key);

    const localLegacy = env(local, host("ll", { ...work, loopbackShared: true }));
    const remoteLoopbackLegacy = env(nucbox, host("rl", { ...work, loopbackShared: true }));
    expect(
      envsOf(groupBrowsers([source("chrome", "Chrome")], [localLegacy, legacy, updated])),
    ).toEqual([
      ["Chrome", [local, cups]],
      ["Chrome", [nucbox]],
    ]);
    expect(
      envsOf(groupBrowsers([source("chrome", "Chrome")], [localLegacy, remoteLoopbackLegacy])),
    ).toEqual([
      ["Chrome", [local]],
      ["Chrome", [nucbox]],
    ]);
  });

  it("keeps the manage dialog open across renames and peer connects, and closed after disconnect", async () => {
    const chrome = { label: "Chrome on macOS", browserName: "Chrome" };
    const first = groupBrowsers(
      [],
      [{ environmentId: nucbox, local: false, hosts: [host("x", { browserId: "bx", ...chrome })] }],
    );
    await using screen = await render(yourBrowsers(first));

    await userEvent.click(screen.getByRole("button", { name: "Manage" }));
    await expect
      .element(page.getByRole("dialog", { name: "Manage Chrome · Chrome on macOS" }))
      .toBeVisible();

    const renamed = host("x", { browserId: "bx", label: "Work on macOS", browserName: "Work" });
    const peer = host("y", { browserId: "by", ...chrome });
    const next = groupBrowsers(
      [],
      [
        { environmentId: nucbox, local: false, hosts: [renamed] },
        { environmentId: cups, local: false, hosts: [peer] },
      ],
    );
    await screen.rerender(yourBrowsers(next));
    await expect
      .element(page.getByRole("dialog", { name: "Manage Work · Work on macOS" }))
      .toBeVisible();

    await screen.rerender(yourBrowsers(groupBrowsers([], [])));
    expect(page.getByRole("dialog").query()).toBeNull();
    await screen.rerender(yourBrowsers(first));
    expect(page.getByRole("dialog").query()).toBeNull();
  });
});

describe("OtherWaysToPair", () => {
  it("offers the manual ways for one picked environment", async () => {
    await using screen = await render(
      <OtherWaysToPair environments={environments} launchable={false} defaultOpen />,
    );

    await expect
      .element(screen.getByRole("combobox", { name: "Environment to pair with" }))
      .toMatchTextContent("Julius's MacBook Pro");
    await expect.element(screen.getByRole("button", { name: "Install extension" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Pair a browser" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy pairing link" })).toBeVisible();
  });
});
