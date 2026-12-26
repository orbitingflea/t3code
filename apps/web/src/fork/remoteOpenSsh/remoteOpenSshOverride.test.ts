import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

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
  it("uses server-configured SSH target without Tailscale or mDNS", () => {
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
  });

  it("enables remote links with custom ports via browser override", () => {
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
});
