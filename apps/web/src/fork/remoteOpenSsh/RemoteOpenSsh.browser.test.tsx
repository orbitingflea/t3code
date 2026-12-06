import { EnvironmentId, type EditorId, type RemoteOpenTarget } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render as renderUi } from "../../../test/render";
import type { RemoteOpenState } from "~/remoteOpen";
import { REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY } from "./remoteOpenSshOverride";

const state = vi.hoisted(() => ({
  remote: { mode: "remote-unavailable" } as RemoteOpenState,
  clientEditors: ["vscode"] as readonly EditorId[],
  openUrl: vi.fn(),
  markHintSeen: vi.fn(),
  environments: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig?: { readonly remoteOpenTargets?: ReadonlyArray<RemoteOpenTarget> };
  }>,
  navigate: vi.fn(),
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
import { RemoteOpenSshSetting } from "./RemoteOpenSshSetting";

const envId = EnvironmentId.make("env-web-1");

function makeTestScope() {
  window.localStorage.clear();
  state.openUrl.mockReset();
  state.navigate.mockReset();
  return {
    [Symbol.dispose]: () => {
      window.localStorage.clear();
      state.openUrl.mockReset();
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
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "dev@example.com:99999");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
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
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "  ssh://alice@dev.example.com:2222  ");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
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
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "alice@dev.example.com:22");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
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
});

describe("OpenInPicker SSH menu integration", () => {
  it("shows Configure SSH host when unavailable and navigates to settings", async () => {
    using _scope = makeTestScope();
    state.remote = { mode: "remote-unavailable" };
    state.clientEditors = ["vscode"];
    state.environments = [{ environmentId: envId, label: "Remote Linux" }];

    await using _screen = await renderUi(
      <OpenInPicker
        environmentId={envId}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        availableEditors={[]}
        openInCwd="/home/dev/project"
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Choose editor"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const configureItem = items.find((item) => item.textContent?.includes("Configure SSH host"));
    expect(configureItem).toBeDefined();

    await act(async () => configureItem!.click());
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/settings/general",
      hash: "remote-open-ssh",
    });
  });

  it("opens VS Code Remote-SSH links for both folders and files (including custom ports)", async () => {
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
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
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
          keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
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
});
