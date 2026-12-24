import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeZlib from "node:zlib";

import { browserCommand } from "../cli/browser.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { chromeBrands, fullChromeRelease, HEADLESS_SHELL_PROFILE } from "./previewChrome.ts";

const storedZip = (entries: ReadonlyArray<{ readonly name: string; readonly mode: number }>) => {
  const records: Array<Buffer> = [];
  const directory: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.name.endsWith("/") ? "" : "#!/bin/sh\n");
    const crc = NodeZlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    records.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, centralDirectory, end]);
};

it("pins full Chrome where its archive unpacks, and keeps the shell on macOS", () => {
  expect(fullChromeRelease("linux64")).toMatchObject({
    version: PreviewBrowser.VERSION,
    product: "chrome",
    executable: "chrome",
    url: expect.stringMatching(/\/linux64\/chrome-linux64\.zip$/),
  });
  expect(fullChromeRelease("win64")?.executable).toBe("chrome.exe");
  expect(fullChromeRelease("mac-arm64")).toBeNull();
});

it.effect.each([
  { label: "no profile", restricted: "1\n", profile: undefined, blocked: true },
  {
    label: "the profile an older T3 wrote",
    restricted: "1\n",
    profile: HEADLESS_SHELL_PROFILE,
    blocked: true,
  },
  {
    label: "the current profile",
    restricted: "1\n",
    profile: PreviewBrowserHost.APPARMOR_PROFILE,
    blocked: false,
  },
  {
    label: "an administrator's profile",
    restricted: "1\n",
    profile: "profile edited {}\n",
    blocked: false,
  },
  {
    label: "no userns restriction",
    restricted: "0\n",
    profile: HEADLESS_SHELL_PROFILE,
    blocked: false,
  },
])("full Chrome's sandbox counts as blocked with $label", (input) =>
  Effect.gen(function* () {
    const files = new Map([
      ["/proc/sys/kernel/apparmor_restrict_unprivileged_userns", input.restricted],
    ]);
    if (input.profile !== undefined)
      files.set(PreviewBrowserHost.APPARMOR_PROFILE_PATH, input.profile);
    const fileSystem = FileSystem.makeNoop({
      exists: (path) => Effect.succeed(files.has(path)),
      readFileString: (path) => {
        const content = files.get(path);
        return content === undefined ? Effect.die(`no ${path}`) : Effect.succeed(content);
      },
    });
    const blocked = yield* PreviewBrowserHost.sandboxBlocked.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
    expect(blocked).toBe(input.blocked);
  }),
);

it("builds the brand list real Chrome sends", () => {
  // Read from google-chrome 150.0.7871.114 with navigator.userAgentData.getHighEntropyValues.
  expect(chromeBrands(150, (version) => version)).toEqual([
    { brand: "Not;A=Brand", version: "8" },
    { brand: "Chromium", version: "150" },
    { brand: "Google Chrome", version: "150" },
  ]);
  expect(chromeBrands(156, (version) => version)[0]).toEqual({
    brand: "Not:A-Brand",
    version: "8",
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("full Chrome install", (it) => {
  it.effect("installs the chrome executable under tools/chrome and keeps the shell", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-full-chrome-test-" });
      const shell = path.join(baseDir, "tools", "chrome-headless-shell", "fixture");
      yield* fs.makeDirectory(path.join(shell, "1.0.0"), { recursive: true });
      const archive = storedZip([
        { name: "chrome-fixture/", mode: 0o40755 },
        { name: "chrome-fixture/chrome", mode: 0o100755 },
      ]);
      const browser = yield* PreviewBrowser.makePreviewBrowser({
        baseDir,
        release: {
          version: "1.2.3",
          platform: "fixture",
          product: "chrome",
          executable: "chrome",
          url: "https://storage.googleapis.com/chrome-fixture.zip",
          bytes: archive.byteLength,
          sha256: Hex.encode(yield* digest.digest(Digest.sha256, archive).pipe(Effect.orDie)),
        },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() =>
              Object.defineProperty(
                HttpClientResponse.fromWeb(request, new Response(null)),
                "stream",
                { value: Stream.make(archive) },
              ),
            ),
          ),
        ),
      );

      expect(yield* browser.executable).toBe(
        path.join(baseDir, "tools", "chrome", "fixture", "1.2.3", "chrome"),
      );
      expect(yield* fs.exists(shell)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

it.effect("t3 browser setup as root rewrites the profile an older T3 wrote", () =>
  Effect.gen(function* () {
    const browserRoot = "/home/me/.t3/tools/chrome-headless-shell";
    const browser = `${browserRoot}/linux64/154/chrome-headless-shell`;
    const files = new Map([
      ["/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "1\n"],
      [browser, ""],
      ["/usr/bin/apt-get", ""],
      ["/usr/bin/Xvfb", ""],
      [PreviewBrowserHost.APPARMOR_PROFILE_PATH, HEADLESS_SHELL_PROFILE],
    ]);
    const directories = new Map([
      [browserRoot, ["linux64"]],
      [`${browserRoot}/linux64`, ["154"]],
    ]);
    const notFound = (method: string, target: string) =>
      PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method,
        pathOrDescriptor: target,
      });
    const commands: Array<string> = [];
    const fileSystem = FileSystem.makeNoop({
      exists: (target) => Effect.succeed(files.has(target)),
      readFileString: (target) => {
        const content = files.get(target);
        return content === undefined
          ? Effect.fail(notFound("readFileString", target))
          : Effect.succeed(content);
      },
      readDirectory: (target) => {
        const entries = directories.get(target);
        return entries === undefined
          ? Effect.fail(notFound("readDirectory", target))
          : Effect.succeed(entries);
      },
      writeFileString: (target, content) => Effect.sync(() => void files.set(target, content)),
    });
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") throw new Error("Expected a standard command");
        commands.push([command.command, ...command.args].join(" "));
        const output =
          command.command === "fc-match"
            ? "/usr/share/fonts/sans.ttf"
            : command.command === browser
              ? "Chrome 154\n"
              : "";
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.make(new TextEncoder().encode(output)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    yield* Command.runWith(browserCommand, { version: "0.0.0" })([
      "setup",
      "--base-dir",
      "/home/me/.t3",
    ]).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.UserId, 0),
      Effect.provideService(HostProcess.Environment, { SUDO_USER: "me" }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

    const output = (yield* TestConsole.logLines).join("\n");
    expect(commands.filter((command) => command.startsWith("apparmor_parser"))).toEqual([
      `apparmor_parser -r ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}`,
    ]);
    expect(files.get(PreviewBrowserHost.APPARMOR_PROFILE_PATH)).toBe(
      PreviewBrowserHost.APPARMOR_PROFILE,
    );
    expect(output).toContain("Wrote and loaded");
    expect(output).toContain("This host is ready for T3's browser.");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  ),
);
