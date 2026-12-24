import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import { ASSET_ROUTE_PREFIX, issueAssetUrl, resolveAsset } from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { layerAssetRoute } from "../http.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-non-workspace-html-grant-",
});

const layerTest = Layer.mergeAll(
  NodeHttpPlatform.layer,
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
  Layer.mock(Orchestrator.OrchestratorV2)({
    getTurnItem: () => Effect.succeed(null),
  }),
  layerConfig,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig)),
  AssetSigner.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
  ),
  WorkspacePreviewRevisions.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

function splitToken(relativeUrl: string): { readonly token: string; readonly fileName: string } {
  const suffix = relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
  const separator = suffix.indexOf("/");
  if (separator <= 0) {
    throw new Error(`Unexpected asset URL: ${relativeUrl}`);
  }
  return {
    token: suffix.slice(0, separator),
    fileName: suffix.slice(separator + 1),
  };
}

describe("non-workspace HTML folder grants and static preview extensions", () => {
  it.effect(
    "grants dedicated non-workspace HTML subdirectories access to sibling and nested preview assets over HTTP",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-folder-grant-" }),
        );
        const workspaceRoot = path.join(base, "workspace");
        const home = path.join(base, "home");
        const viewerDir = path.join(home, "viewer");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(path.join(viewerDir, "vendor", "katex", "fonts"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(viewerDir, "assets"), { recursive: true });
        yield* fs.makeDirectory(path.join(viewerDir, ".cache"), { recursive: true });

        const htmlPath = path.join(viewerDir, "index.html");
        yield* fs.writeFileString(htmlPath, "<!doctype html><h1>Viewer</h1>");
        yield* fs.writeFileString(path.join(home, "outside.png"), "outside");
        yield* fs.writeFileString(path.join(viewerDir, ".env"), "SECRET=1");
        yield* fs.writeFileString(path.join(viewerDir, ".cache", "hidden.css"), "body{}");
        yield* fs.writeFileString(path.join(viewerDir, "secret.key"), "private");

        const allowedAssets = [
          ["vendor/katex/katex.min.css", "body { color: red; }", "text/css"],
          ["vendor/katex/katex.min.js", "console.log(1);", "text/javascript"],
          ["vendor/katex/fonts/KaTeX_Main-Regular.woff2", "font-bytes", "font/woff2"],
          ["assets/fig1.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml"],
          ["version.json", '{"v":1}', "application/json"],
          ["notes.txt", "plain notes", "text/plain"],
          ["table.csv", "a,b\n1,2\n", "text/csv"],
          ["table.tsv", "a\tb\n1\t2\n", "text/tab-separated-values"],
          ["feed.xml", "<root/>", "application/xml"],
          ["calc.wasm", "\0asm", "application/wasm"],
          ["app.js.map", '{"version":3}', "application/json"],
        ] as const;

        for (const [relativePath, content] of allowedAssets) {
          yield* fs.writeFileString(path.join(viewerDir, relativePath), content);
        }

        const clock = yield* Clock.Clock;
        const shared = yield* Layer.build(
          Layer.mergeAll(
            layerTest,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.succeed(Clock.Clock, clock),
            Layer.succeed(HostProcess.HomeDirectory, home),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(
          layerAssetRoute.pipe(Layer.provideMerge(Layer.succeedContext(shared))),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        for (const resource of [
          { _tag: "media-file" as const, threadId: ThreadId.make("thread-1"), path: htmlPath },
          { _tag: "draft-workspace-file" as const, cwd: workspaceRoot, path: htmlPath },
        ]) {
          const issued = yield* issueAssetUrl({ resource, workspaceRoot }).pipe(
            Effect.provide(shared),
          );
          const { token, fileName } = splitToken(issued.relativeUrl);
          expect(fileName).toBe("index.html");

          const entryResponse = yield* Effect.promise(() =>
            handler(new Request(`http://127.0.0.1${issued.relativeUrl}`)),
          );
          expect(entryResponse.status).toBe(200);
          expect(entryResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(entryResponse.headers.get("cache-control")).toBe("private, no-cache");
          expect(entryResponse.headers.get("content-security-policy")).toContain(
            "connect-src data: blob:",
          );

          for (const [relativePath, content, expectedMime] of allowedAssets) {
            const response = yield* Effect.promise(() =>
              handler(
                new Request(`http://127.0.0.1${ASSET_ROUTE_PREFIX}/${token}/${relativePath}`),
              ),
            );
            expect(response.status, relativePath).toBe(200);
            expect(response.headers.get("content-type"), relativePath).toBe(expectedMime);
            expect(yield* Effect.promise(() => response.text()), relativePath).toBe(content);
            if (relativePath.endsWith(".svg") || relativePath.endsWith(".xml")) {
              expect(response.headers.get("content-security-policy"), relativePath).toContain(
                "sandbox",
              );
            }
          }

          for (const blockedPath of [
            "../outside.png",
            "%2e%2e/outside.png",
            "..%2Foutside.png",
            "vendor/../../outside.png",
            "/index.html",
            "vendor/",
            "vendor\\katex\\katex.min.css",
            ".env",
            ".cache/hidden.css",
            "secret.key",
          ]) {
            expect(
              yield* resolveAsset(token, blockedPath).pipe(Effect.provide(shared)),
              blockedPath,
            ).toBeNull();
          }
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps HTML directly in root-holding folders, hidden HTML entries, and downloads scoped to one file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-exact-roots-" }),
        );
        const home = path.join(base, "home");
        const tmpRoot = path.join(base, "tmp-root");
        const extraRoot = path.join(base, "extra-root");
        const dedicated = path.join(home, "dedicated");
        for (const directory of [home, tmpRoot, extraRoot, dedicated]) {
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(path.join(directory, "loose.html"), "<h1>Loose</h1>");
          yield* fs.writeFileString(path.join(directory, "sibling.css"), "body{}");
          yield* fs.writeFileString(path.join(directory, "sibling.json"), "{}");
        }
        // Parent folder holding home also falls back to exact.
        yield* fs.writeFileString(path.join(base, "above-home.html"), "<h1>Above</h1>");
        yield* fs.writeFileString(path.join(base, "sibling.css"), "body{}");
        // Hidden HTML entry inside a dedicated folder stays exact so it still opens.
        yield* fs.writeFileString(path.join(dedicated, ".hidden.html"), "<h1>Hidden</h1>");

        const env: NodeJS.ProcessEnv = {
          TMPDIR: tmpRoot,
          T3CODE_HOST_FILES_EXTRA_ROOTS: extraRoot,
        };

        for (const [htmlPath, entryName] of [
          [path.join(home, "loose.html"), "loose.html"],
          [path.join(tmpRoot, "loose.html"), "loose.html"],
          [path.join(extraRoot, "loose.html"), "loose.html"],
          [path.join(base, "above-home.html"), "above-home.html"],
          [path.join(dedicated, ".hidden.html"), ".hidden.html"],
        ] as const) {
          const issued = yield* issueAssetUrl({
            resource: {
              _tag: "media-file",
              threadId: ThreadId.make("thread-1"),
              path: htmlPath,
            },
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, env),
          );
          const { token } = splitToken(issued.relativeUrl);
          expect(yield* resolveAsset(token, entryName), htmlPath).toMatchObject({
            kind: "file",
            path: htmlPath,
            mimeType: "text/html",
          });
          expect(yield* resolveAsset(token, "sibling.css"), htmlPath).toBeNull();
          expect(yield* resolveAsset(token, "sibling.json"), htmlPath).toBeNull();
        }

        // Downloads of HTML in a dedicated folder stay exact attachments.
        const downloadIssued = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: ThreadId.make("thread-1"),
            path: path.join(dedicated, "loose.html"),
            disposition: "attachment",
          },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, env),
        );
        const downloadToken = splitToken(downloadIssued.relativeUrl).token;
        expect(yield* resolveAsset(downloadToken, "loose.html")).toMatchObject({
          kind: "file",
          download: true,
        });
        expect(yield* resolveAsset(downloadToken, "sibling.css")).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "blocks symlink escapes, symlinks to hidden or disallowed files, and server internal paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-symlink-guard-" }),
        );
        const home = path.join(base, "home");
        const viewerDir = path.join(home, "viewer");
        const otherDir = path.join(home, "other");
        yield* fs.makeDirectory(path.join(viewerDir, ".private"), { recursive: true });
        yield* fs.makeDirectory(otherDir, { recursive: true });

        const htmlPath = path.join(viewerDir, "index.html");
        yield* fs.writeFileString(htmlPath, "<h1>Viewer</h1>");
        yield* fs.writeFileString(path.join(otherDir, "outside.json"), '{"secret":true}');
        yield* fs.writeFileString(path.join(viewerDir, ".private", "secret.json"), "{}");
        yield* fs.writeFileString(path.join(viewerDir, "secret.key"), "key");
        yield* fs.writeFileString(path.join(config.stateDir, "settings.json"), "{}");

        yield* fs.symlink(path.join(otherDir, "outside.json"), path.join(viewerDir, "escape.json"));
        yield* fs.symlink(
          path.join(viewerDir, ".private", "secret.json"),
          path.join(viewerDir, "hidden-link.json"),
        );
        yield* fs.symlink(
          path.join(viewerDir, "secret.key"),
          path.join(viewerDir, "disguised.css"),
        );
        yield* fs.symlink(config.stateDir, path.join(viewerDir, "state"));

        // Symlinked root alias still keeps files directly in the real root exact.
        const homeLink = path.join(base, "home-link");
        yield* fs.symlink(home, homeLink);
        yield* fs.writeFileString(path.join(home, "root.html"), "<h1>Root</h1>");
        yield* fs.writeFileString(path.join(home, "root-sibling.json"), "{}");

        const issued = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: htmlPath },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        const { token } = splitToken(issued.relativeUrl);

        expect(yield* resolveAsset(token, "escape.json")).toBeNull();
        expect(yield* resolveAsset(token, "hidden-link.json")).toBeNull();
        expect(yield* resolveAsset(token, "disguised.css")).toBeNull();
        expect(yield* resolveAsset(token, "state/settings.json")).toBeNull();

        const rootIssued = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: ThreadId.make("thread-1"),
            path: path.join(home, "root.html"),
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, homeLink));
        const rootToken = splitToken(rootIssued.relativeUrl).token;
        expect(yield* resolveAsset(rootToken, "root.html")).toMatchObject({ kind: "file" });
        expect(yield* resolveAsset(rootToken, "root-sibling.json")).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "invalidates a non-workspace HTML folder grant when the folder is replaced, including mid-request",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-folder-pin-" }),
        );
        const home = path.join(base, "home");
        const viewerDir = path.join(home, "viewer");
        yield* fs.makeDirectory(viewerDir, { recursive: true });
        const htmlPath = path.join(viewerDir, "index.html");
        const dataPath = path.join(viewerDir, "data.json");
        yield* fs.writeFileString(htmlPath, "<h1>Viewer</h1>");
        yield* fs.writeFileString(dataPath, '{"ok":true}');

        const replaceFolder = (archiveName: string) =>
          Effect.gen(function* () {
            yield* fs.rename(viewerDir, path.join(home, archiveName));
            yield* fs.makeDirectory(viewerDir);
            yield* fs.writeFileString(dataPath, '{"swapped":true}');
          });

        const first = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: htmlPath },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        const firstToken = splitToken(first.relativeUrl).token;
        expect(yield* resolveAsset(firstToken, "data.json")).toMatchObject({
          kind: "file",
          path: dataPath,
        });

        yield* replaceFolder("viewer-old");
        expect(yield* resolveAsset(firstToken, "data.json")).toBeNull();

        yield* fs.writeFileString(htmlPath, "<h1>Viewer 2</h1>");
        const second = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: htmlPath },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        const secondToken = splitToken(second.relativeUrl).token;

        const swapped: Array<string> = [];
        const racingFs = FileSystem.FileSystem.of({
          ...fs,
          stat: (target) =>
            target === dataPath && swapped.length === 0
              ? Effect.sync(() => {
                  swapped.push(target);
                }).pipe(
                  Effect.andThen(replaceFolder("viewer-older")),
                  Effect.andThen(fs.stat(target)),
                )
              : fs.stat(target),
        });

        const raced = yield* resolveAsset(secondToken, "data.json").pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
        );
        expect(swapped).toEqual([dataPath]);
        expect(raced).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("allows benign static data extensions for workspace HTML previews", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-workspace-static-ext-" }),
      );
      const htmlPath = path.join(root, "report.html");
      yield* fs.writeFileString(htmlPath, "<h1>Report</h1>");

      const extensions = ["json", "txt", "csv", "tsv", "xml", "wasm", "map"] as const;
      for (const ext of extensions) {
        yield* fs.writeFileString(path.join(root, `data.${ext}`), `body-${ext}`);
      }

      const issued = yield* issueAssetUrl({
        resource: { _tag: "workspace-file", threadId: ThreadId.make("thread-1"), path: htmlPath },
        workspaceRoot: root,
      });
      const { token } = splitToken(issued.relativeUrl);

      for (const ext of extensions) {
        expect(yield* resolveAsset(token, `data.${ext}`), ext).toEqual({
          kind: "file",
          path: path.join(root, `data.${ext}`),
          renderIntent: "file-preview",
          htmlPolicy: "file-page",
        });
      }
      expect(yield* resolveAsset(token, "../secret.txt")).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
