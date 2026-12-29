import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  renderAuthorizedKeys,
  syncAuthorizedKeys,
} from "./authorizedKeys.ts";
import { normalizeGitHubUsername } from "./githubKeys.ts";
import { parseAndValidateSshPublicKey } from "./publicKey.ts";
import type { SshIdentityStoreFile } from "./schema.ts";
import { makeEd25519PublicKey, makeRsaPublicKey } from "./testKeys.ts";

const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("authorized_keys sync and GitHub username normalization", () => {
  it.effect("preserves unmanaged lines, deduplicates across owners, and omits options", () =>
    Effect.gen(function* () {
      const sharedKey = yield* parseAndValidateSshPublicKey(makeEd25519PublicKey(0x11, "shared"));
      const rsaKey = yield* parseAndValidateSshPublicKey(makeRsaPublicKey(0x22, 256, "work"));

      const store: SshIdentityStoreFile = {
        version: 1,
        owners: {
          "email:alice@example.com": [
            {
              id: "entry-1",
              kind: "github",
              username: "octocat",
              keys: [sharedKey],
              createdAt: "2026-12-06T00:00:00.000Z",
              updatedAt: "2026-12-06T00:00:00.000Z",
              lastSyncedAt: "2026-12-06T00:00:00.000Z",
            },
          ],
          "email:bob@example.com": [
            {
              id: "entry-2",
              kind: "public-key",
              label: "My Laptop (2026)\nInjected",
              key: sharedKey,
              createdAt: "2026-12-06T00:00:00.000Z",
              updatedAt: "2026-12-06T00:00:00.000Z",
            },
            {
              id: "entry-3",
              kind: "public-key",
              label: "Workstation #1",
              key: rsaKey,
              createdAt: "2026-12-06T00:00:00.000Z",
              updatedAt: "2026-12-06T00:00:00.000Z",
            },
          ],
        },
      };

      const existing = [
        "# Existing host admin key",
        `from="10.0.0.1" ${makeEd25519PublicKey(0x99, "admin@host")}`,
        "",
        MANAGED_BLOCK_START,
        makeEd25519PublicKey(0xaa, "stale-managed"),
        MANAGED_BLOCK_END,
        "",
        "# Manual trailing entry",
        makeEd25519PublicKey(0xbb, "tail@host"),
        "",
      ].join("\n");

      const firstRender = renderAuthorizedKeys(existing, store);
      // Idempotent on second pass.
      const secondRender = renderAuthorizedKeys(firstRender, store);
      expect(secondRender).toBe(firstRender);

      expect(firstRender).toContain("# Existing host admin key");
      expect(firstRender).toContain('from="10.0.0.1"');
      expect(firstRender).toContain("# Manual trailing entry");
      expect(firstRender).toContain("tail@host");
      expect(firstRender).not.toContain("stale-managed");

      // Managed block has exactly 2 deduplicated lines and starts directly with keyType.
      const startIdx = firstRender.indexOf(MANAGED_BLOCK_START);
      const endIdx = firstRender.indexOf(MANAGED_BLOCK_END);
      expect(startIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(startIdx);
      const managedBody = firstRender
        .slice(startIdx + MANAGED_BLOCK_START.length, endIdx)
        .trim()
        .split("\n");
      expect(managedBody).toHaveLength(2);
      expect(managedBody[0]).toBe(
        `${sharedKey.keyType} ${sharedKey.keyData} t3code:github:octocat`,
      );
      expect(managedBody[1]).toBe(`${rsaKey.keyType} ${rsaKey.keyData} t3code:key:Workstation-1`);

      // Removing all managed keys strips the block cleanly while keeping unmanaged lines.
      const cleared = renderAuthorizedKeys(firstRender, { version: 1, owners: {} });
      expect(cleared).not.toContain(MANAGED_BLOCK_START);
      expect(cleared).not.toContain(MANAGED_BLOCK_END);
      expect(cleared).toContain("# Existing host admin key");
      expect(cleared).toContain("# Manual trailing entry");
    }).pipe(Effect.provide(layerBase)),
  );

  it.effect("does not drop unmanaged keys when an orphan start marker has no end marker", () =>
    Effect.gen(function* () {
      const key = yield* parseAndValidateSshPublicKey(makeEd25519PublicKey(0x12));
      const corrupted = [
        MANAGED_BLOCK_START,
        makeEd25519PublicKey(0x55, "unmanaged-after-orphan"),
        "",
      ].join("\n");

      const rendered = renderAuthorizedKeys(corrupted, {
        version: 1,
        owners: {
          local: [
            {
              id: "id-1",
              kind: "public-key",
              label: "local-key",
              key,
              createdAt: "2026-12-06T00:00:00.000Z",
              updatedAt: "2026-12-06T00:00:00.000Z",
            },
          ],
        },
      });

      expect(rendered).toContain("unmanaged-after-orphan");
      expect(rendered).toContain(`${key.keyType} ${key.keyData} t3code:key:local-key`);
    }).pipe(Effect.provide(layerBase)),
  );

  it.effect(
    "tightens standard ~/.ssh and newly created dirs without chmodding existing custom dirs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-authkeys-" });
        const sshDir = path.join(tempRoot, ".ssh");
        const authKeysPath = path.join(sshDir, "authorized_keys");

        // Pre-create standard ~/.ssh with overly permissive modes to verify hardening.
        yield* fs.makeDirectory(sshDir, { recursive: true });
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* fs.chmod(sshDir, 0o755);
        }
        yield* fs.writeFileString(authKeysPath, "# unmanaged\n");
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* fs.chmod(authKeysPath, 0o644);
        }

        const key = yield* parseAndValidateSshPublicKey(makeEd25519PublicKey(0x31));
        const store: SshIdentityStoreFile = {
          version: 1,
          owners: {
            local: [
              {
                id: "k1",
                kind: "public-key",
                label: "primary",
                key,
                createdAt: "2026-12-06T00:00:00.000Z",
                updatedAt: "2026-12-06T00:00:00.000Z",
              },
            ],
          },
        };
        yield* syncAuthorizedKeys(authKeysPath, store).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempRoot),
        );

        const content = yield* fs.readFileString(authKeysPath);
        expect(content).toContain("# unmanaged");
        expect(content).toContain(`${key.keyType} ${key.keyData} t3code:key:primary`);

        // Pre-existing custom directory keeps its mode; newly created custom directory is tightened.
        const customExistingDir = path.join(tempRoot, "custom-existing");
        const customExistingFile = path.join(customExistingDir, "authorized_keys");
        yield* fs.makeDirectory(customExistingDir, { recursive: true });
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* fs.chmod(customExistingDir, 0o755);
        }
        yield* syncAuthorizedKeys(customExistingFile, store).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempRoot),
        );

        const customCreatedDir = path.join(tempRoot, "nested", "custom-created");
        const customCreatedFile = path.join(customCreatedDir, "authorized_keys");
        yield* syncAuthorizedKeys(customCreatedFile, store).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempRoot),
        );

        // If another process creates a custom directory concurrently before mkdir, keep its mode.
        const customRacedDir = path.join(tempRoot, "custom-raced");
        const customRacedFile = path.join(customRacedDir, "authorized_keys");
        let raced = false;
        const racingFs: FileSystem.FileSystem = {
          ...fs,
          makeDirectory: (dir, options) =>
            dir === customRacedDir && !raced
              ? Effect.gen(function* () {
                  raced = true;
                  yield* fs.makeDirectory(dir, { recursive: false, mode: 0o755 });
                  if ((yield* HostProcess.Platform) !== "win32") {
                    yield* fs.chmod(dir, 0o755);
                  }
                  return yield* fs.makeDirectory(dir, options);
                })
              : fs.makeDirectory(dir, options),
        };
        yield* syncAuthorizedKeys(customRacedFile, store).pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
          Effect.provideService(HostProcess.HomeDirectory, tempRoot),
        );

        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(sshDir)).mode & 0o777).toBe(0o700);
          expect((yield* fs.stat(authKeysPath)).mode & 0o777).toBe(0o600);
          expect((yield* fs.stat(customExistingDir)).mode & 0o777).toBe(0o755);
          expect((yield* fs.stat(customExistingFile)).mode & 0o777).toBe(0o600);
          expect((yield* fs.stat(customCreatedDir)).mode & 0o777).toBe(0o700);
          expect((yield* fs.stat(customCreatedFile)).mode & 0o777).toBe(0o600);
          expect((yield* fs.stat(customRacedDir)).mode & 0o777).toBe(0o755);
          expect((yield* fs.stat(customRacedFile)).mode & 0o777).toBe(0o600);
        }
      }).pipe(Effect.provide(layerBase)),
  );

  it.effect("normalizes valid GitHub usernames and rejects invalid inputs", () =>
    Effect.gen(function* () {
      const validCases: ReadonlyArray<readonly [string, string]> = [
        ["octocat", "octocat"],
        ["Octo-Cat", "octo-cat"],
        ["@OctoCat", "octocat"],
        ["https://github.com/OctoCat", "octocat"],
        ["https://github.com/OctoCat/", "octocat"],
        ["https://github.com/OctoCat.keys", "octocat"],
        ["http://www.github.com/octo-cat", "octo-cat"],
        ["github.com/octocat", "octocat"],
        ["github.com/octocat.keys", "octocat"],
      ];

      for (const [input, expected] of validCases) {
        expect(yield* normalizeGitHubUsername(input)).toBe(expected);
      }

      const invalidCases = [
        "",
        "   ",
        "-leading",
        "trailing-",
        "double--hyphen",
        "a".repeat(40),
        "@@octocat",
        "https://gitlab.com/octocat",
        "https://github.com/octocat/repo",
        "https://github.com/octocat?tab=repositories",
        "https://github.com/octocat#top",
        "octo cat",
      ];

      for (const input of invalidCases) {
        const exit = yield* Effect.exit(normalizeGitHubUsername(input));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            _tag: "Fail",
            error: { code: "invalid_username" },
          });
        }
      }
    }),
  );
});
