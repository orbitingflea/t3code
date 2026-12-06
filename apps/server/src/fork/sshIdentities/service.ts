import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../../config.ts";
import { syncAuthorizedKeys, writeFileAtomicallyWithMode } from "./authorizedKeys.ts";
import { readSshIdentitiesConfig } from "./config.ts";
import {
  fetchGitHubSshKeys,
  normalizeGitHubUsername,
  type FetchGitHubSshKeysOptions,
} from "./githubKeys.ts";
import { parseAndValidateSshPublicKey, sanitizeLabel } from "./publicKey.ts";
import {
  SshIdentityStoreFile,
  sshIdentityError,
  type SshGitHubIdentityEntry,
  type SshIdentityEntry,
  type SshPublicKeyIdentityEntry,
} from "./schema.ts";

const STORE_FILE_NAME = "ssh-identities.json";
const EMPTY_STORE: SshIdentityStoreFile = { version: 1, owners: {} };

const decodeStoreJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SshIdentityStoreFile));

export interface SshIdentitiesServiceOptions {
  readonly githubFetch?: FetchGitHubSshKeysOptions;
}

function serializeStore(store: SshIdentityStoreFile): string {
  return `${JSON.stringify(store, null, 2)}\n`;
}

function entriesForOwner(
  store: SshIdentityStoreFile,
  ownerKey: string,
): ReadonlyArray<SshIdentityEntry> {
  return Object.hasOwn(store.owners, ownerKey) ? (store.owners[ownerKey] ?? []) : [];
}

function withOwnerEntries(
  store: SshIdentityStoreFile,
  ownerKey: string,
  entries: ReadonlyArray<SshIdentityEntry>,
): SshIdentityStoreFile {
  const nextOwners: Record<string, Array<SshIdentityEntry>> = {};
  for (const [key, value] of Object.entries(store.owners)) {
    if (key !== ownerKey) {
      nextOwners[key] = [...value];
    }
  }
  if (entries.length > 0) {
    nextOwners[ownerKey] = [...entries];
  }
  return {
    version: 1,
    owners: nextOwners,
  };
}

export const makeSshIdentitiesService = Effect.fn("ForkSshIdentitiesService.make")(function* (
  options?: SshIdentitiesServiceOptions,
) {
  // Single lock serializes all store writes and authorized_keys syncs.
  const lock = yield* Semaphore.make(1);

  const resolveStorePath = Effect.fnUntraced(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return path.join(serverConfig.stateDir, STORE_FILE_NAME);
  });

  const readStoreUnlocked = Effect.fn("ForkSshIdentitiesService.readStoreUnlocked")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const storePath = yield* resolveStorePath();
    const raw = yield* fs.readFileString(storePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<string | null>(null),
      ),
    );
    if (raw === null) {
      return { store: EMPTY_STORE, previousRaw: null };
    }
    const store = yield* decodeStoreJson(raw);
    return { store, previousRaw: raw };
  });

  const persistAndSyncUnlocked = Effect.fn("ForkSshIdentitiesService.persistAndSyncUnlocked")(
    function* (nextStore: SshIdentityStoreFile, previousRaw: string | null) {
      const storePath = yield* resolveStorePath();
      const { authorizedKeysPath } = yield* readSshIdentitiesConfig();
      const fs = yield* FileSystem.FileSystem;

      yield* writeFileAtomicallyWithMode({
        filePath: storePath,
        contents: serializeStore(nextStore),
        fileMode: 0o600,
      });

      yield* syncAuthorizedKeys(authorizedKeysPath, nextStore).pipe(
        Effect.tapError(() =>
          previousRaw === null
            ? fs.remove(storePath, { force: true }).pipe(Effect.ignore)
            : writeFileAtomicallyWithMode({
                filePath: storePath,
                contents: previousRaw,
                fileMode: 0o600,
              }).pipe(Effect.ignore),
        ),
      );
    },
  );

  const list = Effect.fn("ForkSshIdentitiesService.list")(function* (ownerKey: string) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store } = yield* readStoreUnlocked();
        return entriesForOwner(store, ownerKey);
      }),
    );
  });

  const addGitHub = Effect.fn("ForkSshIdentitiesService.addGitHub")(function* (
    ownerKey: string,
    rawUsername: string,
  ) {
    const username = yield* normalizeGitHubUsername(rawUsername);

    // Pre-check duplicate before making an outbound GitHub request.
    const alreadyExists = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store } = yield* readStoreUnlocked();
        return entriesForOwner(store, ownerKey).some(
          (entry) => entry.kind === "github" && entry.username === username,
        );
      }),
    );
    if (alreadyExists) {
      return yield* sshIdentityError("duplicate", `GitHub user "${username}" is already linked.`);
    }

    // Fetch and validate keys outside the file lock so network latency does not block other callers.
    const keys = yield* fetchGitHubSshKeys(username, options?.githubFetch);

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store, previousRaw } = yield* readStoreUnlocked();
        const existingEntries = entriesForOwner(store, ownerKey);
        if (
          existingEntries.some((entry) => entry.kind === "github" && entry.username === username)
        ) {
          return yield* sshIdentityError(
            "duplicate",
            `GitHub user "${username}" is already linked.`,
          );
        }

        const now = DateTime.formatIso(yield* DateTime.now);
        const random = yield* SecureRandom.SecureRandom;
        const entry: SshGitHubIdentityEntry = {
          id: yield* random.uuidV4(),
          kind: "github",
          username,
          keys: [...keys],
          createdAt: now,
          updatedAt: now,
          lastSyncedAt: now,
        };

        const nextStore = withOwnerEntries(store, ownerKey, [...existingEntries, entry]);
        yield* persistAndSyncUnlocked(nextStore, previousRaw);
        return entry;
      }),
    );
  });

  const addPublicKey = Effect.fn("ForkSshIdentitiesService.addPublicKey")(function* (
    ownerKey: string,
    rawPublicKey: string,
    rawLabel?: string | null,
  ) {
    const key = yield* parseAndValidateSshPublicKey(rawPublicKey);
    const label = sanitizeLabel(rawLabel);

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store, previousRaw } = yield* readStoreUnlocked();
        const existingEntries = entriesForOwner(store, ownerKey);
        if (
          existingEntries.some(
            (entry) => entry.kind === "public-key" && entry.key.fingerprint === key.fingerprint,
          )
        ) {
          return yield* sshIdentityError("duplicate", "This SSH public key is already added.");
        }

        const now = DateTime.formatIso(yield* DateTime.now);
        const random = yield* SecureRandom.SecureRandom;
        const entry: SshPublicKeyIdentityEntry = {
          id: yield* random.uuidV4(),
          kind: "public-key",
          label,
          key,
          createdAt: now,
          updatedAt: now,
        };

        const nextStore = withOwnerEntries(store, ownerKey, [...existingEntries, entry]);
        yield* persistAndSyncUnlocked(nextStore, previousRaw);
        return entry;
      }),
    );
  });

  const deleteEntry = Effect.fn("ForkSshIdentitiesService.deleteEntry")(function* (
    ownerKey: string,
    id: string,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store, previousRaw } = yield* readStoreUnlocked();
        const existingEntries = entriesForOwner(store, ownerKey);
        const remainingEntries = existingEntries.filter((entry) => entry.id !== id);
        if (remainingEntries.length === existingEntries.length) {
          return yield* sshIdentityError("not_found", "SSH identity was not found.");
        }

        const nextStore = withOwnerEntries(store, ownerKey, remainingEntries);
        yield* persistAndSyncUnlocked(nextStore, previousRaw);
        return { deleted: true as const, id };
      }),
    );
  });

  const refreshGitHub = Effect.fn("ForkSshIdentitiesService.refreshGitHub")(function* (
    ownerKey: string,
    id: string,
  ) {
    const targetUsername = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store } = yield* readStoreUnlocked();
        const entry = entriesForOwner(store, ownerKey).find((candidate) => candidate.id === id);
        if (entry === undefined) {
          return yield* sshIdentityError("not_found", "SSH identity was not found.");
        }
        if (entry.kind !== "github") {
          return yield* sshIdentityError(
            "invalid_request",
            "Only GitHub SSH identities can be refreshed.",
          );
        }
        return entry.username;
      }),
    );

    const keys = yield* fetchGitHubSshKeys(targetUsername, options?.githubFetch);

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store, previousRaw } = yield* readStoreUnlocked();
        const existingEntries = entriesForOwner(store, ownerKey);
        const index = existingEntries.findIndex((candidate) => candidate.id === id);
        const current = index === -1 ? undefined : existingEntries[index];
        if (current === undefined || current.kind !== "github") {
          return yield* sshIdentityError("not_found", "SSH identity was not found.");
        }

        const now = DateTime.formatIso(yield* DateTime.now);
        const updated: SshGitHubIdentityEntry = {
          ...current,
          keys: [...keys],
          updatedAt: now,
          lastSyncedAt: now,
        };

        const nextEntries = existingEntries.map((candidate, candidateIndex) =>
          candidateIndex === index ? updated : candidate,
        );
        const nextStore = withOwnerEntries(store, ownerKey, nextEntries);
        yield* persistAndSyncUnlocked(nextStore, previousRaw);
        return updated;
      }),
    );
  });

  return {
    list,
    addGitHub,
    addPublicKey,
    deleteEntry,
    refreshGitHub,
  };
});

export type SshIdentitiesService = Effect.Success<ReturnType<typeof makeSshIdentitiesService>>;
