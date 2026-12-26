import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../../config.ts";
import { syncAuthorizedKeys } from "./authorizedKeys.ts";
import {
  fetchGitHubSshKeys,
  normalizeGitHubUsername,
  type FetchGitHubSshKeysOptions,
} from "./githubKeys.ts";
import { parseAndValidateSshPublicKey, sanitizeLabel } from "./publicKey.ts";
import { SshIdentityStoreFile, sshIdentityError, type SshIdentityEntry } from "./schema.ts";

type Entries = ReadonlyArray<SshIdentityEntry>;

const StoreJson = fromJsonStringPretty(SshIdentityStoreFile);
const decodeStore = Schema.decodeEffect(StoreJson);
const encodeStore = Schema.encodeEffect(StoreJson);

export interface SshIdentitiesServiceOptions {
  readonly githubFetch?: FetchGitHubSshKeysOptions;
}

const storePath = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join((yield* ServerConfig.ServerConfig).stateDir, "ssh-identities.json");
});

const readStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(yield* storePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
  const store: SshIdentityStoreFile =
    raw === null ? { version: 1, owners: {} } : yield* decodeStore(raw);
  return { raw, store };
});

const newEntryFields = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const now = DateTime.formatIso(yield* DateTime.now);
  return { id: yield* random.uuidV4(), createdAt: now, updatedAt: now };
});

export const makeSshIdentitiesService = Effect.fn("ForkSshIdentitiesService.make")(function* (
  options?: SshIdentitiesServiceOptions,
) {
  // One lock covers the store and authorized_keys. Requests to GitHub stay outside it.
  const lock = yield* Semaphore.make(1);

  /** Saves the entries that `change` returns for the owner, then syncs authorized_keys. */
  const update = Effect.fn("ForkSshIdentitiesService.update")(function* <A, E, R>(
    ownerKey: string,
    authorizedKeysPath: string,
    change: (entries: Entries) => Effect.Effect<readonly [Entries, A], E, R>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* storePath;
    const { raw, store } = yield* readStore;
    const [entries, result] = yield* change(store.owners[ownerKey] ?? []);
    const owners =
      entries.length === 0
        ? Record.remove(store.owners, ownerKey)
        : { ...store.owners, [ownerKey]: entries };
    const next = { ...store, owners };

    yield* writeFileStringAtomically({ filePath, contents: `${yield* encodeStore(next)}\n` });
    yield* syncAuthorizedKeys(authorizedKeysPath, next).pipe(
      Effect.tapError(() =>
        (raw === null
          ? fs.remove(filePath, { force: true })
          : writeFileStringAtomically({ filePath, contents: raw })
        ).pipe(Effect.ignore({ log: true })),
      ),
    );
    return result;
  }, lock.withPermits(1));

  const list = Effect.fn("ForkSshIdentitiesService.list")(function* (ownerKey: string) {
    const { store } = yield* readStore;
    return store.owners[ownerKey] ?? [];
  });

  const addGitHub = Effect.fn("ForkSshIdentitiesService.addGitHub")(function* (
    ownerKey: string,
    rawUsername: string,
    authorizedKeysPath: string,
  ) {
    const username = yield* normalizeGitHubUsername(rawUsername);
    const refuseLinked = (entries: Entries) =>
      entries.some((entry) => entry.kind === "github" && entry.username === username)
        ? sshIdentityError("duplicate", `GitHub user "${username}" is already linked.`)
        : Effect.void;

    yield* refuseLinked(yield* list(ownerKey));
    const keys = yield* fetchGitHubSshKeys(username, options?.githubFetch);
    return yield* update(
      ownerKey,
      authorizedKeysPath,
      Effect.fnUntraced(function* (entries) {
        yield* refuseLinked(entries);
        const fields = yield* newEntryFields;
        const entry: SshIdentityEntry = {
          ...fields,
          kind: "github",
          username,
          keys,
          lastSyncedAt: fields.updatedAt,
        };
        return [[...entries, entry], entry] as const;
      }),
    );
  });

  const addPublicKey = Effect.fn("ForkSshIdentitiesService.addPublicKey")(function* (
    ownerKey: string,
    rawPublicKey: string,
    rawLabel: string | null | undefined,
    authorizedKeysPath: string,
  ) {
    const key = yield* parseAndValidateSshPublicKey(rawPublicKey);
    return yield* update(
      ownerKey,
      authorizedKeysPath,
      Effect.fnUntraced(function* (entries) {
        if (
          entries.some(
            (entry) => entry.kind === "public-key" && entry.key.fingerprint === key.fingerprint,
          )
        ) {
          return yield* sshIdentityError("duplicate", "This SSH public key is already added.");
        }
        const entry: SshIdentityEntry = {
          ...(yield* newEntryFields),
          kind: "public-key",
          label: sanitizeLabel(rawLabel),
          key,
        };
        return [[...entries, entry], entry] as const;
      }),
    );
  });

  const deleteEntry = Effect.fn("ForkSshIdentitiesService.deleteEntry")(function* (
    ownerKey: string,
    id: string,
    authorizedKeysPath: string,
  ) {
    return yield* update(
      ownerKey,
      authorizedKeysPath,
      Effect.fnUntraced(function* (entries) {
        const remaining = entries.filter((entry) => entry.id !== id);
        if (remaining.length === entries.length) {
          return yield* sshIdentityError("not_found", "SSH identity was not found.");
        }
        return [remaining, { deleted: true, id }] as const;
      }),
    );
  });

  const refreshGitHub = Effect.fn("ForkSshIdentitiesService.refreshGitHub")(function* (
    ownerKey: string,
    id: string,
    authorizedKeysPath: string,
  ) {
    const current = (yield* list(ownerKey)).find((entry) => entry.id === id);
    if (current === undefined) {
      return yield* sshIdentityError("not_found", "SSH identity was not found.");
    }
    if (current.kind !== "github") {
      return yield* sshIdentityError(
        "invalid_request",
        "Only GitHub SSH identities can be refreshed.",
      );
    }

    const keys = yield* fetchGitHubSshKeys(current.username, options?.githubFetch);
    return yield* update(
      ownerKey,
      authorizedKeysPath,
      Effect.fnUntraced(function* (entries) {
        if (!entries.some((entry) => entry.id === id)) {
          return yield* sshIdentityError("not_found", "SSH identity was not found.");
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        const updated = { ...current, keys, updatedAt: now, lastSyncedAt: now };
        return [entries.map((entry) => (entry.id === id ? updated : entry)), updated] as const;
      }),
    );
  });

  return { list, addGitHub, addPublicKey, deleteEntry, refreshGitHub };
});
