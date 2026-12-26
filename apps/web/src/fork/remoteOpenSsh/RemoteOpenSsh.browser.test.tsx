import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId, RemoteOpenTarget } from "@t3tools/contracts/editor";
import { shortcutLabelForCommand } from "~/keybindings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";

const OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL = shortcutLabelForCommand(
  DEFAULT_RESOLVED_KEYBINDINGS,
  "editor.openFavorite",
);
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { ToastProvider } from "~/components/ui/toast";
import type { RemoteOpenState } from "~/remoteOpen";
import { REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY } from "./remoteOpenSshOverride";
import {
  REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY,
  REMOTE_OPEN_SSH_LAUNCH_HINT_SEEN_KEY,
  REMOTE_OPEN_SSH_PREFERENCE_KEY,
} from "./sshDeviceStorage";
import { SSH_LAUNCH_HINT_TIMEOUT_MS } from "./SshLaunchHintCard";
import type { SshIdentityEntry } from "./sshIdentityClient";
import { resetRemoteSshCapabilitiesCache } from "./useRemoteSshCapabilities";

const state = vi.hoisted(() => ({
  remote: { mode: "remote-unavailable" } as RemoteOpenState,
  clientEditors: ["vscode"] as readonly EditorId[],
  canOperateHost: true,
  openInEditorRun: vi.fn(),
  openUrl: vi.fn(),
  markHintSeen: vi.fn(),
  environments: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig?: { readonly remoteOpenTargets?: ReadonlyArray<RemoteOpenTarget> };
  }>,
  navigate: vi.fn(),
}));

vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: (() => state.canOperateHost) as never,
  useEnvironmentScope: (() => state.canOperateHost) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.openInEditorRun) as never,
}));

vi.mock(import("~/remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => state.clientEditors,
  useRemoteOpenHint: () => [true, state.markHintSeen] as const,
  openRemoteEditorUrl: state.openUrl,
}));

vi.mock(import("~/state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    environments: state.environments,
    presentationById: new Map(),
  })) as never,
  useEnvironment: (() => state.environments[0] ?? null) as never,
}));

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRouter: (() => ({ navigate: state.navigate })) as never,
}));

import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { editorLabelForPlatform } from "~/editorLabels";
import { RemoteOpenSshSetting } from "./RemoteOpenSshSetting";

const envId = EnvironmentId.make("env-web-1");
const VALID_ED25519 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialForBrowserTests123 alice@laptop";

interface MockApiState {
  identitiesSupported: boolean;
  ownerEmail: string | null;
  webEditorUrl: string | null;
  webVscodeAvailable: boolean;
  entries: SshIdentityEntry[];
  githubBehavior: "ok" | "no-keys" | "not-found";
  postPubkeyCalls: number;
  deleteCalls: string[];
  pendingMutationGate?: Promise<void> | null;
}

function makeMockApi(overrides: Partial<MockApiState> = {}): MockApiState {
  return {
    identitiesSupported: true,
    ownerEmail: "alice@example.com",
    webEditorUrl: null,
    webVscodeAvailable: false,
    entries: [],
    githubBehavior: "ok",
    postPubkeyCalls: 0,
    deleteCalls: [],
    ...overrides,
  };
}

function installMockFetch(api: MockApiState) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(url, window.location.origin).pathname;
    const method = (init?.method ?? "GET").toUpperCase();

    if (pathname === "/api/builtin-proxy/status") {
      return Response.json({
        webVscodeAvailable: api.webVscodeAvailable,
        webVscodePath: "/vscode/",
      });
    }

    if (pathname === "/api/ssh-identities" && method === "GET") {
      if (!api.identitiesSupported) {
        return new Response("Not Found", { status: 404 });
      }
      return Response.json({
        ownerEmail: api.ownerEmail,
        webEditorUrl: api.webEditorUrl,
        entries: api.entries,
      });
    }

    if (pathname === "/api/ssh-identities/github" && method === "POST") {
      if (api.pendingMutationGate) await api.pendingMutationGate;
      const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
      const username = body.username ?? "alice";
      if (api.githubBehavior === "no-keys") {
        return Response.json({ code: "github_no_keys", message: "No keys" }, { status: 422 });
      }
      if (api.githubBehavior === "not-found") {
        return Response.json({ code: "github_not_found", message: "Not found" }, { status: 404 });
      }
      const entry: SshIdentityEntry = {
        id: `gh-${api.entries.length + 1}`,
        kind: "github",
        username,
        keys: [
          {
            keyType: "ssh-ed25519",
            keyData: "AAAAC3NzaC1lZDI1NTE5AAAAIMockKey",
            fingerprint: "SHA256:mockGitHubFingerprint",
            comment: null,
          },
        ],
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
        lastSyncedAt: "2026-12-06T00:00:00.000Z",
      };
      api.entries = [...api.entries, entry];
      return Response.json({ entry }, { status: 201 });
    }

    if (pathname === "/api/ssh-identities/public-key" && method === "POST") {
      api.postPubkeyCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        publicKey?: string;
        label?: string | null;
      };
      const entry: SshIdentityEntry = {
        id: `pk-${api.entries.length + 1}`,
        kind: "public-key",
        label: body.label ?? "alice@laptop",
        key: {
          keyType: "ssh-ed25519",
          keyData: "AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialForBrowserTests123",
          fingerprint: "SHA256:mockPubkeyFingerprint",
          comment: "alice@laptop",
        },
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
      };
      api.entries = [...api.entries, entry];
      return Response.json({ entry }, { status: 201 });
    }

    if (pathname.startsWith("/api/ssh-identities/") && method === "DELETE") {
      if (api.pendingMutationGate) await api.pendingMutationGate;
      const id = decodeURIComponent(pathname.slice("/api/ssh-identities/".length));
      api.deleteCalls.push(id);
      api.entries = api.entries.filter((entry) => entry.id !== id);
      return Response.json({ deleted: true, id }, { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  });
}

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === text,
  );
}

function makeTestScope(api?: MockApiState) {
  window.localStorage.clear();
  resetRemoteSshCapabilitiesCache();
  state.openUrl.mockReset();
  state.openInEditorRun.mockReset();
  state.canOperateHost = true;
  state.navigate.mockReset();
  const fetchSpy = installMockFetch(
    api ?? makeMockApi({ identitiesSupported: false, webVscodeAvailable: false }),
  );
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  return {
    openSpy,
    [Symbol.dispose]: () => {
      fetchSpy.mockRestore();
      openSpy.mockRestore();
      window.localStorage.clear();
      resetRemoteSshCapabilitiesCache();
      state.openUrl.mockReset();
      state.openInEditorRun.mockReset();
      state.navigate.mockReset();
    },
  };
}

describe("RemoteOpenSshSetting", () => {
  it("saves, validates, cancels, and clears browser SSH overrides (including custom ports) in localStorage", async () => {
    using _scope = makeTestScope();
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice", port: 2222 },
    };
    state.environments = [
      {
        environmentId: envId,
        label: "Remote Linux",
        serverConfig: {
          remoteOpenTargets: [
            { kind: "configured", host: "dev.example.com", username: "alice", port: 2222 },
          ],
        },
      },
    ];

    await using screen = await renderUi(<RemoteOpenSshSetting />);
    expect(screen.container.textContent).toContain(
      "Server default: alice@dev.example.com:2222 (server).",
    );

    const input = screen.container.querySelector<HTMLInputElement>(
      'input[aria-label="SSH host override"]',
    );
    expect(input).not.toBeNull();

    // Out-of-range port is rejected with an inline alert and not stored.
    await act(async () => {
      setControlValue(input!, "dev@example.com:99999");
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain("1 and 65535");
    expect(window.localStorage.getItem(REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY)).toBeNull();

    // Escape discards invalid draft.
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(input!.value).toBe("");

    // Valid custom-port target saves normalized JSON map to localStorage.
    await act(async () => {
      setControlValue(input!, "  ssh://alice@dev.example.com:2222  ");
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY) ?? "{}"),
    ).toEqual({
      [envId]: "alice@dev.example.com:2222",
    });

    // Port 22 normalizes to omitted.
    await act(async () => {
      setControlValue(input!, "alice@dev.example.com:22");
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY) ?? "{}"),
    ).toEqual({
      [envId]: "alice@dev.example.com",
    });

    // Reset button clears the override.
    const resetButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear SSH host override"]',
    );
    expect(resetButton).not.toBeNull();
    await act(async () => resetButton!.click());
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY) ?? "{}"),
    ).toEqual({});
  });

  it("exposes consolidated SSH public keys management reusing the MANAGE dialog", async () => {
    const api = makeMockApi({
      entries: [
        {
          id: "gh-1",
          kind: "github",
          username: "alice",
          keys: [
            {
              keyType: "ssh-ed25519",
              keyData: "AAAAC3NzaC1lZDI1NTE5AAAAIMockKey",
              fingerprint: "SHA256:mock",
              comment: null,
            },
          ],
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
          lastSyncedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    });
    using _scope = makeTestScope(api);
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY,
      JSON.stringify({ [envId]: true }),
    );
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(<RemoteOpenSshSetting />);
    const manageBtn = findButtonByText("Manage SSH keys");
    expect(manageBtn).toBeDefined();
    await act(async () => manageBtn!.click());

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Saved under alice@example.com.");
      expect(document.body.textContent).toContain("GitHub @alice");
    });
    // Add form starts collapsed when keys exist.
    expect(findButtonByText("Add public key")).toBeDefined();

    // Deleting requires confirmation, and deleting the last key clears device confirmation and expands the add form.
    await act(async () => findButtonByText("Remove")!.click());
    const confirmBtn = findButtonByText("Confirm remove");
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());

    await vi.waitFor(() => {
      expect(api.deleteCalls).toEqual(["gh-1"]);
      expect(document.body.textContent).toContain("No SSH public keys saved yet.");
    });
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY) ?? "{}"),
    ).toEqual({});
  });
});

describe("OpenInPicker SSH menu, onboarding, and safeguards", () => {
  it("shows Manage SSH keys and Configure SSH host when unavailable and navigates to settings", async () => {
    using _scope = makeTestScope();
    state.remote = { mode: "remote-unavailable" };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Choose editor"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent?.includes("Manage SSH keys…"))).toBe(true);
    const configureItem = items.find((item) => item.textContent?.includes("Configure SSH host"));
    expect(configureItem).toBeDefined();

    await act(async () => configureItem!.click());
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/general",
      hash: "remote-open-ssh",
    });
  });

  it("opens VS Code Remote-SSH links directly when server has no /api/ssh-identities endpoint", async () => {
    using _scope = makeTestScope();
    state.remote = {
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "dev.example.com", username: "alice", port: 2222 },
    };
    state.clientEditors = ["vscode"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
        openInCwdIsFile={false}
        compact
      />,
    );

    const expectedHex = Array.from(
      new TextEncoder().encode(
        JSON.stringify({ hostName: "dev.example.com", user: "alice", port: 2222 }),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");

    const openFolderBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preferred editor"]',
    );
    expect(openFolderBtn).not.toBeNull();
    await act(async () => openFolderBtn!.click());
    expect(state.openUrl).toHaveBeenCalledWith(
      `vscode://vscode-remote/ssh-remote+${expectedHex}/home/dev/project?windowId=_blank`,
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Choose editor"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(
      items.some((item) => item.textContent?.includes("SSH host: alice@dev.example.com:2222")),
    ).toBe(true);

    await act(async () =>
      screen.rerender(
        <OpenInPicker
          environmentId={envId}
          openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
          availableEditors={[]}
          openInCwd="/home/dev/project/src/main.ts"
          openInCwdIsFile={true}
          compact
        />,
      ),
    );
    const openFileBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preferred editor"]',
    );
    await act(async () => openFileBtn!.click());
    expect(state.openUrl).toHaveBeenLastCalledWith(
      `vscode://vscode-remote/ssh-remote+${expectedHex}/home/dev/project/src/main.ts:1:1`,
    );
  });

  it("runs first-time CHOOSE -> ADD_KEY -> launch + bottom-right first-launch hint card and suppresses hint on second launch", async () => {
    const api = makeMockApi({ webVscodeAvailable: true, entries: [] });
    using _scope = makeTestScope(api);
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <ToastProvider>
        <OpenInPicker
          environmentId={envId}
          openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
          availableEditors={[]}
          openInCwd="/home/dev/project"
          displayMode="panel"
        />
      </ToastProvider>,
    );

    // Wait for initial capability probe to settle so VSCode Web availability is known.
    await vi.waitFor(() => {
      expect(document.querySelector('button[aria-label="Open in VS Code"]')).not.toBeNull();
    });
    const primaryBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open in VS Code"]',
    )!;
    await act(async () => primaryBtn.click());

    // CHOOSE dialog opens with unmarked VSCode vs marked VSCode Web.
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Is VSCode installed on this computer?");
      expect(document.body.textContent).toContain("No, use VSCode Web");
    });

    const chooseDesktop = document.querySelector<HTMLButtonElement>(
      '[data-slot="ssh-choose-desktop"]',
    )!;
    await act(async () => chooseDesktop.click());

    // 0 server keys -> opens ADD_KEY.
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Add SSH public key");
    });

    const ghInput = document.querySelector<HTMLInputElement>('input[placeholder="username"]')!;
    await act(async () => setControlValue(ghInput, "alice"));

    const saveBtn = findButtonByText("Save and open")!;
    await act(async () => saveBtn.click());

    await vi.waitFor(() => {
      expect(state.openUrl).toHaveBeenCalledWith(
        "vscode://vscode-remote/ssh-remote+alice%40dev.example.com/home/dev/project?windowId=_blank",
      );
    });
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY) ?? "{}"),
    ).toEqual({ [envId]: true });
    expect(JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_PREFERENCE_KEY) ?? "{}")).toEqual(
      { [envId]: "desktop" },
    );
    expect(
      JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_LAUNCH_HINT_SEEN_KEY) ?? "{}"),
    ).toEqual({ [envId]: true });

    // First-launch hint renders in the fork-owned bottom-right card, not global top-right toastManager.
    await vi.waitFor(() => {
      const card = document.querySelector<HTMLElement>(
        '[data-slot="ssh-launch-hint"][data-position="bottom-right"]',
      );
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain("Opening VSCode");
      expect(card!.textContent).toContain("Install Remote-SSH");
      expect(card!.textContent).toContain("Use VSCode Web");
      expect(card!.textContent).toContain("Manage SSH keys");
    });
    expect(document.querySelector('[data-slot="toast-title"]')).toBeNull();

    // Manually closing the bottom-right card dismisses it immediately.
    const closeBtn = document.querySelector<HTMLButtonElement>(
      '[data-slot="ssh-launch-hint-close"]',
    )!;
    expect(closeBtn).not.toBeNull();
    await act(async () => closeBtn.click());
    expect(document.querySelector('[data-slot="ssh-launch-hint"]')).toBeNull();

    // Second launch on this computer launches immediately without showing any hint card or toast.
    await act(async () => primaryBtn.click());
    await vi.waitFor(() => {
      expect(state.openUrl).toHaveBeenCalledTimes(2);
    });
    expect(document.querySelector('[data-slot="ssh-launch-hint"]')).toBeNull();
    expect(document.querySelector('[data-slot="toast-title"]')).toBeNull();
  });

  it("auto-dismisses the first-launch bottom-right card after 30s", async () => {
    const api = makeMockApi({
      webVscodeAvailable: false,
      entries: [
        {
          id: "gh-seed",
          kind: "github",
          username: "alice",
          keys: [
            {
              keyType: "ssh-ed25519",
              keyData: "AAAAC3NzaC1lZDI1NTE5AAAAIMockKey",
              fingerprint: "SHA256:mock",
              comment: null,
            },
          ],
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
          lastSyncedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    });
    using _scope = makeTestScope(api);
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY,
      JSON.stringify({ [envId]: true }),
    );
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_PREFERENCE_KEY,
      JSON.stringify({ [envId]: "desktop" }),
    );
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
        displayMode="panel"
      />,
    );

    const primaryBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open in VS Code"]',
    )!;
    // Wait for capabilities fetch before switching to fake timers.
    await vi.waitFor(() => {
      expect(primaryBtn).not.toBeNull();
    });
    await act(async () => {
      await Promise.resolve();
    });

    using _timers = fakeTimers();
    await act(async () => {
      primaryBtn.click();
    });
    expect(state.openUrl).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-slot="ssh-launch-hint"][data-position="bottom-right"]'),
    ).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(SSH_LAUNCH_HINT_TIMEOUT_MS - 1);
    });
    expect(document.querySelector('[data-slot="ssh-launch-hint"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector('[data-slot="ssh-launch-hint"]')).toBeNull();
  });

  it("omits extra ASCII space after full-width Chinese colon in SSH host menu item", async () => {
    using _scope = makeTestScope();
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice", port: 2222 },
    };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
      />,
      { locale: "zh" },
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => trigger.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(
      items.some((item) => item.textContent?.trim() === "SSH 主机：alice@dev.example.com:2222"),
    ).toBe(true);
  });

  it("defaults primary button to VSCode Web when SSH is unavailable and VSCode Web is available", async () => {
    const api = makeMockApi({ webVscodeAvailable: true, entries: [] });
    using scope = makeTestScope(api);
    state.remote = { mode: "remote-unavailable" };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
        displayMode="panel"
      />,
    );

    let primaryBtn: HTMLButtonElement | null = null;
    await vi.waitFor(() => {
      primaryBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Open in VSCode Web"]',
      );
      expect(primaryBtn).not.toBeNull();
      expect(primaryBtn!.disabled).toBe(false);
    });

    await act(async () => primaryBtn!.click());
    expect(scope.openSpy).toHaveBeenCalledWith(
      expect.stringContaining("/vscode/?folder=%2Fhome%2Fdev%2Fproject"),
      "_blank",
      "noopener,noreferrer",
    );
    // Does not persist a vscode-web override when falling back from remote-unavailable.
    expect(window.localStorage.getItem(REMOTE_OPEN_SSH_PREFERENCE_KEY)).toBeNull();

    // Also works when desktop was previously preferred before SSH became unavailable.
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_PREFERENCE_KEY,
      JSON.stringify({ [envId]: "desktop" }),
    );
    await act(async () => {
      screen.rerender(
        <OpenInPicker
          environmentId={envId}
          openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
          availableEditors={[]}
          openInCwd="/home/dev/project"
          displayMode="panel"
        />,
      );
    });
    const primaryBtnAfterPref = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open in VSCode Web"]',
    );
    expect(primaryBtnAfterPref).not.toBeNull();
    expect(primaryBtnAfterPref!.disabled).toBe(false);
    await act(async () => primaryBtnAfterPref!.click());
    expect(scope.openSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_PREFERENCE_KEY) ?? "{}")).toEqual(
      { [envId]: "desktop" },
    );
  });

  it("launches immediately from toolbar dropdown, shares CONFIRM_DEVICE across Cursor, and adapts copy", async () => {
    const api = makeMockApi({
      webVscodeAvailable: true,
      entries: [
        {
          id: "gh-seed",
          kind: "github",
          username: "alice",
          keys: [
            {
              keyType: "ssh-ed25519",
              keyData: "AAAAC3NzaC1lZDI1NTE5AAAAIMockKey",
              fingerprint: "SHA256:mock",
              comment: null,
            },
          ],
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
          lastSyncedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    });
    using _scope = makeTestScope(api);
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode", "cursor"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose editor"]',
    )!;
    await act(async () => trigger.click());

    const cursorItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Cursor"),
    );
    expect(cursorItem).toBeDefined();

    // Clicking Cursor in toolbar dropdown launches immediately into CONFIRM_DEVICE (second computer).
    await act(async () => cursorItem!.click());

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(
        "Is this computer's public key already in this list?",
      );
      expect(document.body.textContent).toContain("GitHub @alice");
    });

    const proceedBtn = findButtonByText("Already included, open Cursor");
    expect(proceedBtn).toBeDefined();
    await act(async () => proceedBtn!.click());

    await vi.waitFor(() => {
      expect(state.openUrl).toHaveBeenCalledWith(
        "cursor://vscode-remote/ssh-remote+alice%40dev.example.com/home/dev/project?windowId=_blank",
      );
    });
  });

  it("blocks private keys live on the frontend and handles GitHub no-key jump with command box above textarea", async () => {
    const api = makeMockApi({
      webVscodeAvailable: true,
      entries: [],
      githubBehavior: "no-keys",
    });
    using _scope = makeTestScope(api);
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_PREFERENCE_KEY,
      JSON.stringify({ [envId]: "desktop" }),
    );
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
        compact
      />,
    );

    const openBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preferred editor"]',
    )!;
    await act(async () => openBtn.click());

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Add SSH public key");
    });

    // Submit GitHub username with no keys -> info alert + Paste public key + rightmost Use VSCode Web.
    const ghInput = document.querySelector<HTMLInputElement>('input[placeholder="username"]')!;
    await act(async () => setControlValue(ghInput, "nokeyuser"));
    await act(async () => findButtonByText("Save and open")!.click());

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-slot="ssh-github-no-keys-alert"]')?.textContent,
      ).toContain("GitHub account @nokeyuser has no saved SSH public keys.");
    });

    const footerButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button'),
    ].map((btn) => btn.textContent?.trim());
    expect(footerButtons).toEqual(["Paste public key", "Use VSCode Web"]);

    // Editing username clears the error.
    await act(async () => setControlValue(ghInput, "otheruser"));
    expect(document.querySelector('[data-slot="ssh-github-no-keys-alert"]')).toBeNull();

    // Re-trigger no-keys and click Paste public key -> jumps to Tab 2 with command helper ABOVE textarea.
    await act(async () => findButtonByText("Save and open")!.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="ssh-github-no-keys-alert"]')).not.toBeNull();
    });
    const footerPasteBtn = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button'),
    ].find((btn) => btn.textContent?.trim() === "Paste public key")!;
    await act(async () => footerPasteBtn.click());

    const helperEl = document.querySelector('[data-slot="ssh-cmd-helper"]')!;
    const manualFieldEl = document.querySelector('[data-slot="ssh-manual-field"]')!;
    expect(
      helperEl.compareDocumentPosition(manualFieldEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(helperEl.textContent).toContain("mkdir -p ~/.ssh && chmod 700 ~/.ssh");

    // Live private key interception directly under textarea, submit disabled, never calls server.
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder="ssh-ed25519 AAAA..."]',
    )!;
    await act(async () =>
      setControlValue(textarea, "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE"),
    );

    const pkAlert = document.querySelector('[data-slot="ssh-private-key-alert"]');
    expect(pkAlert).not.toBeNull();
    expect(findButtonByText("Save and open")!.disabled).toBe(true);
    expect(api.postPubkeyCalls).toBe(0);

    // Clear button clears textarea and removes alert.
    await act(async () => findButtonByText("Clear")!.click());
    expect(textarea.value).toBe("");
    expect(document.querySelector('[data-slot="ssh-private-key-alert"]')).toBeNull();

    // Valid public key submits cleanly and launches editor.
    await act(async () => setControlValue(textarea, VALID_ED25519));
    await act(async () => findButtonByText("Save and open")!.click());
    await vi.waitFor(() => {
      expect(api.postPubkeyCalls).toBe(1);
      expect(state.openUrl).toHaveBeenCalled();
    });
  });

  it("renders a single direct VSCode Web button on coarse-pointer narrow touch devices and supports Chinese locale", async () => {
    const api = makeMockApi({ webVscodeAvailable: true, entries: [] });
    using scope = makeTestScope(api);
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }));
    const widthSpy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    try {
      await using _screen = await renderUi(
        <OpenInPicker
          environmentId={envId}
          openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
          availableEditors={[]}
          openInCwd="/home/dev/project"
          displayMode="panel"
        />,
        { locale: "zh" },
      );

      await vi.waitFor(() => {
        expect(
          document.querySelector<HTMLButtonElement>('button[aria-label="用 VSCode 网页版打开"]'),
        ).not.toBeNull();
      });
      // No desktop dropdown caret on touch narrow device when web VS Code is available.
      expect(document.querySelector('button[aria-label="Choose editor"]')).toBeNull();

      const webBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="用 VSCode 网页版打开"]',
      )!;
      await act(async () => webBtn.click());
      expect(scope.openSpy).toHaveBeenCalledWith(
        expect.stringContaining("/vscode/?folder=%2Fhome%2Fdev%2Fproject"),
        "_blank",
        "noopener,noreferrer",
      );
    } finally {
      matchMediaSpy.mockRestore();
      widthSpy.mockRestore();
    }
  });

  it("keeps desktop dropdown on a narrow viewport when pointer is fine (not touch)", async () => {
    const api = makeMockApi({ webVscodeAvailable: true, entries: [] });
    using _scope = makeTestScope(api);
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }));
    const widthSpy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    try {
      await using _screen = await renderUi(
        <OpenInPicker
          environmentId={envId}
          openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
          availableEditors={[]}
          openInCwd="/home/dev/project"
          displayMode="panel"
        />,
      );

      await vi.waitFor(() => {
        expect(document.querySelector('button[aria-label="Choose editor"]')).not.toBeNull();
      });
    } finally {
      matchMediaSpy.mockRestore();
      widthSpy.mockRestore();
    }
  });

  it("preserves upstream local-exec toolbar dropdown behavior without launching or disabling unavailable file-manager", async () => {
    using _scope = makeTestScope();
    state.remote = { mode: "local-exec" };
    state.environments = [{ environmentId: envId, label: "Local Machine" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={["vscode", "cursor", "file-manager"]}
        openInCwd="/home/dev/project/notes.md"
        fileManagerAction="unavailable"
        displayMode="panel"
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose editor"]',
    )!;
    await act(async () => trigger.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent?.includes("Manage SSH keys"))).toBe(false);
    expect(items.some((item) => item.textContent?.includes("SSH host"))).toBe(false);

    // Toolbar dropdown keeps unavailable file-manager selectable as preferred editor (upstream guard).
    const fileManagerLabel = editorLabelForPlatform("file-manager", navigator.platform);
    const fileManagerItem = items.find((item) => item.textContent?.includes(fileManagerLabel));
    expect(fileManagerItem).toBeDefined();
    expect(fileManagerItem!.getAttribute("aria-disabled")).not.toBe("true");

    // Clicking Cursor in local-exec toolbar dropdown updates preference without launching.
    const cursorItem = items.find((item) => item.textContent?.includes("Cursor"));
    expect(cursorItem).toBeDefined();
    await act(async () => cursorItem!.click());

    expect(state.openInEditorRun).not.toHaveBeenCalled();
    expect(state.openUrl).not.toHaveBeenCalled();
    expect(document.querySelector('button[aria-label="Open in Cursor"]')).not.toBeNull();
  });

  it("opens the parent folder in VSCode Web when openInCwdIsFile is true", async () => {
    const api = makeMockApi({ webVscodeAvailable: true, entries: [] });
    using scope = makeTestScope(api);
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_PREFERENCE_KEY,
      JSON.stringify({ [envId]: "vscode-web" }),
    );
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project/src/main.ts"
        openInCwdIsFile={true}
        compact
      />,
    );

    await vi.waitFor(() => {
      expect(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Open file in preferred editor"]',
        )?.disabled,
      ).toBe(false);
    });
    const openBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preferred editor"]',
    )!;
    await act(async () => openBtn.click());
    expect(scope.openSpy).toHaveBeenCalledWith(
      expect.stringContaining("/vscode/?folder=%2Fhome%2Fdev%2Fproject%2Fsrc"),
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("updates cached SSH keys and device confirmation when dialog closes during an in-flight save or delete", async () => {
    const addGate = Promise.withResolvers<void>();
    const api = makeMockApi({
      webVscodeAvailable: false,
      entries: [],
      pendingMutationGate: addGate.promise,
    });
    using _scope = makeTestScope(api);
    window.localStorage.setItem(
      REMOTE_OPEN_SSH_PREFERENCE_KEY,
      JSON.stringify({ [envId]: "desktop" }),
    );
    state.remote = {
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "alice" },
    };
    state.clientEditors = ["vscode"];
    state.openUrl.mockResolvedValue(true);
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        openFavoriteEditorShortcutLabel={OPEN_FAVORITE_EDITOR_SHORTCUT_LABEL}
        availableEditors={[]}
        openInCwd="/home/dev/project"
        compact
      />,
    );

    const openBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preferred editor"]',
    )!;
    await act(async () => openBtn.click());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Add SSH public key");
    });

    const ghInput = document.querySelector<HTMLInputElement>('input[placeholder="username"]')!;
    await act(async () => setControlValue(ghInput, "alice"));
    await act(async () => findButtonByText("Save and open")!.click());

    // Close the dialog before the add RPC settles.
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(),
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("Add SSH public key");
    });

    await act(async () => {
      addGate.resolve();
      await Promise.resolve();
    });

    // Device confirmation updated, dialog did not auto-launch after close, and next click opens directly.
    await vi.waitFor(() => {
      expect(
        JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY) ?? "{}"),
      ).toEqual({ [envId]: true });
    });
    expect(state.openUrl).not.toHaveBeenCalled();

    await act(async () => openBtn.click());
    await vi.waitFor(() => {
      expect(state.openUrl).toHaveBeenCalledTimes(1);
    });

    // Now test closing Manage keys while a delete RPC is in flight.
    const deleteGate = Promise.withResolvers<void>();
    api.pendingMutationGate = deleteGate.promise;

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose editor"]',
    )!;
    await act(async () => trigger.click());
    const manageItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Manage SSH keys"),
    )!;
    await act(async () => manageItem.click());

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("GitHub @alice");
    });
    await act(async () => findButtonByText("Remove")!.click());
    await act(async () => findButtonByText("Confirm remove")!.click());

    // Close the manage dialog before DELETE settles.
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(),
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("Manage SSH keys");
    });

    await act(async () => {
      deleteGate.resolve();
      await Promise.resolve();
    });

    // Cache and device confirmation reflect the deletion, so next editor click prompts to add a key.
    await vi.waitFor(() => {
      expect(
        JSON.parse(window.localStorage.getItem(REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY) ?? "{}"),
      ).toEqual({});
    });
    await act(async () => openBtn.click());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Add SSH public key");
    });
  });
});
