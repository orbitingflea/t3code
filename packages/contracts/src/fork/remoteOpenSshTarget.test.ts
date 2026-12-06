import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildRemoteOpenUrl, RemoteOpenTarget } from "../editor.ts";
import {
  formatRemoteOpenSshTarget,
  normalizeRemoteOpenSshPort,
  parseRemoteOpenSshPort,
  parseRemoteOpenSshTarget,
} from "./remoteOpenSshTarget.ts";

function decodeHexRemoteSshAuthority(url: string | undefined): Record<string, unknown> {
  expect(url).toBeDefined();
  const authority = decodeURIComponent(new URL(url!).pathname.split("/")[1] ?? "");
  expect(authority.startsWith("ssh-remote+")).toBe(true);
  const destination = authority.slice("ssh-remote+".length);
  expect(destination).toMatch(/^(?:[0-9a-f]{2})+$/);
  const bytes = destination.match(/../g)!.map((byte) => Number.parseInt(byte, 16));
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes))) as Record<string, unknown>;
}

describe("parseRemoteOpenSshPort and normalizeRemoteOpenSshPort", () => {
  it("normalizes default port 22 and invalid numbers to undefined", () => {
    expect(normalizeRemoteOpenSshPort(undefined)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(22)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(0)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(65536)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(22.5)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(Number.NaN)).toBeUndefined();
    expect(normalizeRemoteOpenSshPort(1)).toBe(1);
    expect(normalizeRemoteOpenSshPort(2222)).toBe(2222);
    expect(normalizeRemoteOpenSshPort(65535)).toBe(65535);
  });

  it("parses valid ports and normalizes 22 to undefined", () => {
    expect(parseRemoteOpenSshPort("")).toEqual({ _tag: "empty" });
    expect(parseRemoteOpenSshPort("   ")).toEqual({ _tag: "empty" });
    expect(parseRemoteOpenSshPort("22")).toEqual({ _tag: "ok", port: undefined });
    expect(parseRemoteOpenSshPort(" 2222 ")).toEqual({ _tag: "ok", port: 2222 });
    expect(parseRemoteOpenSshPort("1")).toEqual({ _tag: "ok", port: 1 });
    expect(parseRemoteOpenSshPort("65535")).toEqual({ _tag: "ok", port: 65535 });
  });

  it.each(["0", "022", "65536", "-22", "+2222", "22.5", "abc"])(
    "rejects invalid port %j",
    (raw) => {
      expect(parseRemoteOpenSshPort(raw)._tag).toBe("invalid");
    },
  );
});

describe("parseRemoteOpenSshTarget", () => {
  it("returns empty for blank input", () => {
    expect(parseRemoteOpenSshTarget("")).toEqual({ _tag: "empty" });
    expect(parseRemoteOpenSshTarget("   \t\n  ")).toEqual({ _tag: "empty" });
  });

  it("accepts a plain SSH config alias without forcing a username", () => {
    expect(parseRemoteOpenSshTarget("my-dev-box")).toEqual({
      _tag: "ok",
      target: { host: "my-dev-box" },
    });
    expect(parseRemoteOpenSshTarget("  dev.example.com  ")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com" },
    });
  });

  it("parses user@host and strips an optional ssh:// scheme", () => {
    expect(parseRemoteOpenSshTarget("alice@dev.example.com")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", username: "alice" },
    });
    expect(parseRemoteOpenSshTarget("ssh://alice@dev.example.com")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", username: "alice" },
    });
    expect(parseRemoteOpenSshTarget("SSH://my-dev-box")).toEqual({
      _tag: "ok",
      target: { host: "my-dev-box" },
    });
  });

  it("parses host:port and user@host:port and normalizes port 22", () => {
    expect(parseRemoteOpenSshTarget("dev.example.com:2222")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", port: 2222 },
    });
    expect(parseRemoteOpenSshTarget("alice@dev.example.com:2222")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", username: "alice", port: 2222 },
    });
    expect(parseRemoteOpenSshTarget("ssh://alice@dev.example.com:22022")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", username: "alice", port: 22022 },
    });
    expect(parseRemoteOpenSshTarget("dev.example.com:22")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com" },
    });
    expect(parseRemoteOpenSshTarget("alice@dev.example.com:22")).toEqual({
      _tag: "ok",
      target: { host: "dev.example.com", username: "alice" },
    });
  });

  it("allows plus signs in usernames with or without custom ports", () => {
    expect(parseRemoteOpenSshTarget("vm+demo@ssh.example.com")).toEqual({
      _tag: "ok",
      target: { host: "ssh.example.com", username: "vm+demo" },
    });
    expect(parseRemoteOpenSshTarget("vm+demo@ssh.example.com:2222")).toEqual({
      _tag: "ok",
      target: { host: "ssh.example.com", username: "vm+demo", port: 2222 },
    });
  });

  it.each([
    "ssh://",
    "alice@dev example.com",
    "alice@dev.example.com/home/alice",
    "alice@dev.example.com?foo=bar",
    "alice@dev.example.com#frag",
    "-oProxyCommand=evil",
    "-evil:2222",
    "-alice@dev.example.com",
    "@dev.example.com",
    "alice@",
    ":2222",
    "alice@:2222",
    "dev.example.com:",
    "dev.example.com:0",
    "dev.example.com:022",
    "dev.example.com:65536",
    "dev.example.com:abc",
    "dev.example.com:-22",
    "dev.example.com:2222:3333",
    "2001:db8::1",
    "a@b@dev.example.com",
    "[2001:db8::1]",
    "[2001:db8::1]:2222",
    "dev.example.com\nHost *",
  ])("rejects invalid input %j", (raw) => {
    expect(parseRemoteOpenSshTarget(raw)._tag).toBe("invalid");
  });
});

describe("formatRemoteOpenSshTarget", () => {
  it("formats host-only, user@host, and custom-port targets while omitting port 22", () => {
    expect(formatRemoteOpenSshTarget({ host: "my-dev-box" })).toBe("my-dev-box");
    expect(formatRemoteOpenSshTarget({ host: "dev.example.com", username: "alice" })).toBe(
      "alice@dev.example.com",
    );
    expect(formatRemoteOpenSshTarget({ host: "dev.example.com", port: 2222 })).toBe(
      "dev.example.com:2222",
    );
    expect(
      formatRemoteOpenSshTarget({ host: "dev.example.com", username: "alice", port: 2222 }),
    ).toBe("alice@dev.example.com:2222");
    expect(
      formatRemoteOpenSshTarget({ host: "dev.example.com", username: "alice", port: 22 }),
    ).toBe("alice@dev.example.com");
  });
});

describe("RemoteOpenTarget schema and buildRemoteOpenUrl custom port support", () => {
  const decodeTarget = Schema.decodeUnknownSync(RemoteOpenTarget);

  it("decodes optional valid port and rejects out-of-range ports", () => {
    expect(
      decodeTarget({ kind: "configured", host: "dev.example.com", username: "alice", port: 2222 }),
    ).toEqual({ kind: "configured", host: "dev.example.com", username: "alice", port: 2222 });
    expect(decodeTarget({ kind: "configured", host: "dev.example.com" })).toEqual({
      kind: "configured",
      host: "dev.example.com",
    });
    expect(() => decodeTarget({ kind: "configured", host: "dev.example.com", port: 0 })).toThrow();
    expect(() =>
      decodeTarget({ kind: "configured", host: "dev.example.com", port: 65536 }),
    ).toThrow();
  });

  it.each(["vscode", "vscode-insiders", "cursor", "vscodium"] as const)(
    "hex-encodes { hostName, user, port } for %s when a custom port is set",
    (editor) => {
      const folderUrl = buildRemoteOpenUrl({
        editor,
        host: "dev.example.com",
        username: "alice",
        port: 2222,
        absolutePath: "/work/project",
        isFile: false,
      });
      expect(folderUrl).toMatch(
        new RegExp(
          `^${editor}://vscode-remote/ssh-remote\\+[0-9a-f]+/work/project\\?windowId=_blank$`,
        ),
      );
      expect(decodeHexRemoteSshAuthority(folderUrl)).toEqual({
        hostName: "dev.example.com",
        user: "alice",
        port: 2222,
      });

      const fileUrl = buildRemoteOpenUrl({
        editor,
        host: "dev.example.com",
        port: 2222,
        absolutePath: "/work/project/src/app.ts",
        isFile: true,
      });
      expect(fileUrl).toMatch(
        new RegExp(
          `^${editor}://vscode-remote/ssh-remote\\+[0-9a-f]+/work/project/src/app\\.ts:1:1$`,
        ),
      );
      expect(decodeHexRemoteSshAuthority(fileUrl)).toEqual({
        hostName: "dev.example.com",
        port: 2222,
      });
    },
  );

  it("keeps plain authority when port is 22 across VS Code, Zed, and JetBrains", () => {
    expect(
      buildRemoteOpenUrl({
        editor: "vscode",
        host: "dev.example.com",
        username: "alice",
        port: 22,
        absolutePath: "/work/project",
      }),
    ).toBe(
      "vscode://vscode-remote/ssh-remote+alice%40dev.example.com/work/project?windowId=_blank",
    );
    expect(
      buildRemoteOpenUrl({
        editor: "zed",
        host: "dev.example.com",
        username: "alice",
        port: 22,
        absolutePath: "/work/project",
      }),
    ).toBe("zed://ssh/alice@dev.example.com/work/project");
    expect(
      buildRemoteOpenUrl({
        editor: "idea",
        host: "dev.example.com",
        username: "alice",
        port: 22,
        absolutePath: "/work/project",
      }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=dev.example.com&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=alice",
    );
  });

  it("appends :port for Zed and sets p=<port> for JetBrains Gateway", () => {
    expect(
      buildRemoteOpenUrl({
        editor: "zed",
        host: "dev.example.com",
        username: "alice",
        port: 2222,
        absolutePath: "/work/project",
      }),
    ).toBe("zed://ssh/alice@dev.example.com:2222/work/project");
    expect(
      buildRemoteOpenUrl({
        editor: "zed",
        host: "dev.example.com",
        port: 2222,
        absolutePath: "/work/project",
      }),
    ).toBe("zed://ssh/dev.example.com:2222/work/project");
    expect(
      buildRemoteOpenUrl({
        editor: "idea",
        host: "dev.example.com",
        username: "alice",
        port: 2222,
        absolutePath: "/work/project",
      }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=dev.example.com&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=alice&p=2222",
    );
  });
});
