import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  filterAvailableSettingsSearchItems,
  searchSettings,
} from "~/components/settings/settingsSearch";
import { resolveRemoteOpenState } from "~/remoteOpen";

const environmentId = EnvironmentId.make("env-remote-1");

const remotePrimary = new PrimaryConnectionTarget({
  environmentId,
  label: "Dev Server",
  httpBaseUrl: "https://t3.example.com",
  wsBaseUrl: "wss://t3.example.com",
});

const loopbackPrimary = new PrimaryConnectionTarget({
  environmentId,
  label: "Local",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
});

const sshRoute = {
  target: new SshConnectionTarget({ environmentId, label: "Dev Server", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "Dev Server",
      target: {
        alias: "desktop-route-alias",
        username: null,
        hostname: "dev.example.com",
        port: null,
      },
    }),
  ),
};

describe("remote open SSH targets and browser override", () => {
  it("uses server-configured SSH target without Tailscale or mDNS for folders and files", () => {
    const state = resolveRemoteOpenState({
      target: remotePrimary,
      routes: [],
      remoteOpenTargets: [{ kind: "configured", host: "dev.example.com", username: "dev" }],
      isDesktopRenderer: false,
      hostEnvironmentId: null,
    });
    expect(state).toEqual({
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", username: "dev" },
    });
    if (state.mode !== "remote-links") throw new Error("Expected remote-links");
    expect(
      buildRemoteOpenUrl({
        editor: "vscode",
        ...state.host,
        absolutePath: "/home/dev/workspace",
        isFile: false,
      }),
    ).toBe(
      "vscode://vscode-remote/ssh-remote+dev%40dev.example.com/home/dev/workspace?windowId=_blank",
    );
    expect(
      buildRemoteOpenUrl({
        editor: "vscode",
        ...state.host,
        absolutePath: "/home/dev/workspace/src/app.ts",
        isFile: true,
      }),
    ).toBe(
      "vscode://vscode-remote/ssh-remote+dev%40dev.example.com/home/dev/workspace/src/app.ts:1:1",
    );
  });

  it("prefers per-machine browser SSH alias override over mDNS, server target, and saved SSH route", () => {
    const state = resolveRemoteOpenState({
      target: remotePrimary,
      routes: [sshRoute],
      remoteOpenTargets: [
        { kind: "configured", host: "dev.example.com", username: "dev" },
        { kind: "mdns", host: "dev-box.local", username: "dev" },
      ],
      browserSshOverride: "my-t3-alias",
      isDesktopRenderer: false,
      hostEnvironmentId: null,
    });
    expect(state).toEqual({
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "my-t3-alias" },
    });
    if (state.mode !== "remote-links") throw new Error("Expected remote-links");
    expect(
      buildRemoteOpenUrl({
        editor: "vscode",
        ...state.host,
        absolutePath: "/srv/repo",
        isFile: false,
      }),
    ).toBe("vscode://vscode-remote/ssh-remote+my-t3-alias/srv/repo?windowId=_blank");
    expect(
      buildRemoteOpenUrl({
        editor: "vscode",
        ...state.host,
        absolutePath: "/srv/repo/README.md",
        isFile: true,
      }),
    ).toBe("vscode://vscode-remote/ssh-remote+my-t3-alias/srv/repo/README.md:1:1");
  });

  it("enables remote links with custom ports via browser override and server target", () => {
    const state = resolveRemoteOpenState({
      target: new RelayConnectionTarget({ environmentId, label: "Cloud VM" }),
      routes: [],
      remoteOpenTargets: [],
      browserSshOverride: "ssh://alice@cloud.example.com:2222",
      isDesktopRenderer: false,
      hostEnvironmentId: null,
    });
    expect(state).toEqual({
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "cloud.example.com", username: "alice", port: 2222 },
    });
    if (state.mode !== "remote-links") throw new Error("Expected remote-links");

    const vscodeUrl = buildRemoteOpenUrl({
      editor: "vscode",
      ...state.host,
      absolutePath: "/home/alice/repo",
      isFile: false,
    });
    const authority = decodeURIComponent(new URL(vscodeUrl ?? "").pathname.split("/")[1] ?? "");
    const hex = authority.slice("ssh-remote+".length);
    const decoded = JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(hex.match(/../g)!.map((b) => Number.parseInt(b, 16))),
      ),
    );
    expect(decoded).toEqual({ hostName: "cloud.example.com", user: "alice", port: 2222 });
    expect(vscodeUrl?.endsWith("/home/alice/repo?windowId=_blank")).toBe(true);

    expect(
      buildRemoteOpenUrl({
        editor: "zed",
        ...state.host,
        absolutePath: "/home/alice/repo",
      }),
    ).toBe("zed://ssh/alice@cloud.example.com:2222/home/alice/repo");
    expect(
      buildRemoteOpenUrl({
        editor: "idea",
        ...state.host,
        absolutePath: "/home/alice/repo",
      }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=cloud.example.com&launchIde=true&ideHint=IU&projectHint=%2Fhome%2Falice%2Frepo&u=alice&p=2222",
    );
  });

  it("normalizes browser SSH override port 22 to default", () => {
    const state = resolveRemoteOpenState({
      target: remotePrimary,
      routes: [],
      remoteOpenTargets: [],
      browserSshOverride: "alice@cloud.example.com:22",
      isDesktopRenderer: false,
      hostEnvironmentId: null,
    });
    expect(state).toEqual({
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "cloud.example.com", username: "alice" },
    });
  });

  it("keeps local-exec on loopback even when a browser SSH override is stored", () => {
    expect(
      resolveRemoteOpenState({
        target: loopbackPrimary,
        routes: [],
        remoteOpenTargets: [],
        browserSshOverride: "my-t3-alias",
        isDesktopRenderer: false,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("falls back to server target when stored browser override is invalid", () => {
    expect(
      resolveRemoteOpenState({
        target: remotePrimary,
        routes: [],
        remoteOpenTargets: [{ kind: "configured", host: "dev.example.com", port: 2222 }],
        browserSshOverride: "dev.example.com:99999",
        isDesktopRenderer: false,
        hostEnvironmentId: null,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "configured", host: "dev.example.com", port: 2222 },
    });
  });

  it("registers the SSH host override setting in settings search", () => {
    const ids = searchSettings(
      "vscode ssh host alias",
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: false,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
      }),
    ).map((item) => item.id);
    expect(ids).toContain("remote-open-ssh");
  });
});
