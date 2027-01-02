import { CommandId, IsoDateTime, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type DeliverSecretInput,
  type DeliverSecretResult,
  SECRET_DELIVERY_MAX_BYTES,
  SECRET_DELIVERY_TTL_MS,
  SECRET_DELIVERY_WS_METHODS,
  SecretDeliveryError,
  type SecretDeliveryReadInput,
  type SecretDeliveryReadResult,
} from "@t3tools/contracts/fork/secretDelivery";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const STORE_NAME_PREFIX = "secret-delivery-";
const STORE_NAME_PATTERN = /^(secret-delivery-[0-9a-f]{32})\.bin$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

const StoredDelivery = Schema.fromJsonString(
  Schema.Struct({
    threadId: Schema.String,
    projectId: Schema.String,
    turnItemId: Schema.String,
    savedAt: Schema.Number,
    expiresAt: Schema.Number,
    values: Schema.Record(Schema.String, Schema.String),
  }),
);
const encodeStored = Schema.encodeEffect(StoredDelivery);
const decodeStored = Schema.decodeUnknownOption(StoredDelivery);

function stableHex(bytes: Uint8Array): string {
  return Hex.encode(bytes).slice(0, 32);
}

function isWithinDir(path: Path.Path, candidate: string, directory: string): boolean {
  const rel = path.relative(directory, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sameFileIdentity(a: FileSystem.File.Info, b: FileSystem.File.Info): boolean {
  if (a.type !== "File" || b.type !== "File") return false;
  if (a.dev !== b.dev || a.size !== b.size) return false;
  if (Option.isNone(a.ino) || Option.isNone(b.ino) || a.ino.value !== b.ino.value) return false;
  const aMtime = Option.getOrUndefined(a.mtime)?.getTime();
  const bMtime = Option.getOrUndefined(b.mtime)?.getTime();
  return aMtime !== undefined && aMtime === bMtime;
}

export interface SecretDeliveryDeliverInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly input: DeliverSecretInput;
}

export class SecretDeliveryService extends Context.Service<
  SecretDeliveryService,
  {
    readonly deliver: (
      input: SecretDeliveryDeliverInput,
    ) => Effect.Effect<DeliverSecretResult, SecretDeliveryError>;
    readonly read: (
      input: SecretDeliveryReadInput,
    ) => Effect.Effect<SecretDeliveryReadResult, SecretDeliveryError>;
  }
>()("t3/fork/secretDelivery/SecretDeliveryService") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;

  const saltKey = yield* Mac.key(
    Mac.hmacSha256,
    UTF8_ENCODER.encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-delivery-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);

  const storeNameFor = (threadId: ThreadId, turnItemId: TurnItemId) =>
    mac.sign(saltKey, UTF8_ENCODER.encode(`${threadId}\u0000${turnItemId}`)).pipe(
      Effect.orDie,
      Effect.map((tag) => `${STORE_NAME_PREFIX}${stableHex(tag)}`),
    );

  const stableItemId = (threadId: ThreadId, key: string) =>
    mac.sign(saltKey, UTF8_ENCODER.encode(`item\u0000${threadId}\u0000${key}`)).pipe(
      Effect.orDie,
      Effect.map((tag) => TurnItemId.make(`turn-item:secret-delivery:${stableHex(tag)}`)),
    );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a delivered secret value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  const realStoreDir =
    store.directory === undefined
      ? undefined
      : yield* fileSystem
          .realPath(store.directory)
          .pipe(Effect.orElseSucceed(() => store.directory!));

  const readSecretFile = Effect.fn("SecretDeliveryService.readSecretFile")(function* (
    filePath: string,
  ) {
    if (!path.isAbsolute(filePath)) {
      return yield* new SecretDeliveryError({
        reason: "invalid_path",
        detail: "Secret file path must be absolute.",
      });
    }
    const stat = yield* fileSystem.lstat(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new SecretDeliveryError({
            reason: "invalid_path",
            detail: "Secret file does not exist or is unreadable.",
            cause,
          }),
      ),
    );
    if (stat.type !== "File") {
      return yield* new SecretDeliveryError({
        reason: "invalid_path",
        detail: "Secret file must be a regular file, not a symbolic link.",
      });
    }
    const resolved = yield* fileSystem.realPath(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new SecretDeliveryError({
            reason: "invalid_path",
            detail: "Secret file does not exist or is unreadable.",
            cause,
          }),
      ),
    );
    if (
      (realStoreDir !== undefined && isWithinDir(path, resolved, realStoreDir)) ||
      isWithinDir(path, resolved, "/dev/fd") ||
      isWithinDir(path, resolved, "/proc/self/fd")
    ) {
      return yield* new SecretDeliveryError({
        reason: "invalid_path",
        detail: "Secret file path is in a restricted directory.",
      });
    }
    if (Number(stat.size) > SECRET_DELIVERY_MAX_BYTES) {
      return yield* new SecretDeliveryError({ reason: "file_too_large" });
    }
    const bytes = yield* fileSystem
      .readFile(filePath)
      .pipe(Effect.mapError((cause) => new SecretDeliveryError({ reason: "read_failed", cause })));
    const afterStat = yield* fileSystem
      .lstat(filePath)
      .pipe(Effect.mapError((cause) => new SecretDeliveryError({ reason: "read_failed", cause })));
    if (!sameFileIdentity(stat, afterStat)) {
      return yield* new SecretDeliveryError({
        reason: "read_failed",
        detail: "Secret file changed while reading.",
      });
    }
    if (bytes.byteLength > SECRET_DELIVERY_MAX_BYTES) {
      return yield* new SecretDeliveryError({ reason: "file_too_large" });
    }
    const decoded = yield* Effect.try({
      try: () => UTF8_DECODER.decode(bytes),
      catch: () =>
        new SecretDeliveryError({
          reason: "invalid_path",
          detail: "Secret file must contain valid UTF-8 text.",
        }),
    });
    // Strip a single trailing newline only from single-line values (e.g. `echo` / `openssl rand`).
    // Multi-line secrets such as OpenSSH private keys require their final newline verbatim.
    const withoutFinalNewline = decoded.replace(/\r?\n$/, "");
    const value = /[\r\n]/.test(withoutFinalNewline) ? decoded : withoutFinalNewline;
    if (value.trim().length === 0) {
      return yield* new SecretDeliveryError({ reason: "empty_file" });
    }
    return { value, stat };
  });

  const deliver: SecretDeliveryService["Service"]["deliver"] = Effect.fn(
    "SecretDeliveryService.deliver",
  )(function* ({ threadId, providerInstanceId, input }) {
    const hasFile = input.file !== undefined;
    const hasFields = input.fields !== undefined;
    if (hasFile === hasFields) {
      return yield* new SecretDeliveryError({
        reason: "invalid_path",
        detail: "Pass either `file` or `fields`, not both.",
      });
    }
    const entries: ReadonlyArray<{
      readonly key: string;
      readonly filePath: string;
    }> =
      input.fields !== undefined
        ? input.fields.map((field, index) => ({
            key: String(index),
            filePath: field.file,
          }))
        : [{ key: "", filePath: input.file! }];

    const records = yield* threadManagement
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_delivery"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretDeliveryError({ reason: "load_failed", cause })));
    const run = ThreadManagementService.latestActiveRun(records);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== providerInstanceId
    ) {
      return yield* new SecretDeliveryError({
        reason: "load_failed",
        detail: "Delivering a secret requires an active run owned by this MCP provider session.",
      });
    }

    const randomId = yield* random.uuidV4().pipe(Effect.orDie);
    const turnItemId = yield* stableItemId(threadId, `${run.id}:${randomId}`);

    const values: Record<string, string> = {};
    const readStats = new Map<string, FileSystem.File.Info>();
    for (const entry of entries) {
      const readFile = yield* readSecretFile(entry.filePath);
      values[entry.key] = readFile.value;
      if (!readStats.has(entry.filePath)) {
        readStats.set(entry.filePath, readFile.stat);
      }
    }

    const savedAt = yield* Clock.currentTimeMillis;
    const expiresAtMs = savedAt + SECRET_DELIVERY_TTL_MS;
    const expiresAt = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)));
    const storeName = yield* storeNameFor(threadId, turnItemId);
    const encoded = yield* encodeStored({
      threadId,
      projectId: records.thread.projectId,
      turnItemId,
      savedAt,
      expiresAt: expiresAtMs,
      values,
    }).pipe(Effect.orDie);

    yield* store
      .set(storeName, UTF8_ENCODER.encode(encoded))
      .pipe(Effect.mapError((cause) => new SecretDeliveryError({ reason: "store_failed", cause })));

    const fields =
      input.fields === undefined
        ? undefined
        : input.fields.map((field) => ({ label: field.label }));

    yield* threadManagement
      .dispatch({
        type: "secret_delivery.record",
        commandId: CommandId.make(`secret-delivery:${turnItemId}`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        turnItemId,
        label: input.label,
        reason: input.reason,
        ...(input.url === undefined ? {} : { url: input.url }),
        ...(fields === undefined ? {} : { fields }),
        expiresAt,
      })
      .pipe(
        Effect.mapError((cause) => new SecretDeliveryError({ reason: "record_failed", cause })),
        Effect.tapError(() => removeLogged(storeName)),
      );

    let sourceFilesDeleted = false;
    let warning: string | undefined;
    if (input.keepFile !== true) {
      const results = yield* Effect.forEach([...readStats.entries()], ([filePath, originalStat]) =>
        Effect.gen(function* () {
          const currentStat = yield* fileSystem.lstat(filePath);
          if (!sameFileIdentity(originalStat, currentStat)) {
            yield* Effect.logWarning(
              "Skipped deleting delivered secret source file because it changed after reading",
            );
            return false;
          }
          yield* fileSystem.remove(filePath);
          return true;
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not delete delivered secret source file", {
              errorTag: error._tag,
            }).pipe(Effect.as(false)),
          ),
        ),
      );
      sourceFilesDeleted = results.every(Boolean);
      if (!sourceFilesDeleted) {
        warning =
          "Secret was delivered, but one or more source files changed or could not be deleted. Remove them manually.";
      }
    }

    return {
      status: "delivered" as const,
      turnItemId,
      expiresAt,
      sourceFilesDeleted,
      ...(warning === undefined ? {} : { warning }),
    };
  });

  const read: SecretDeliveryService["Service"]["read"] = Effect.fn("SecretDeliveryService.read")(
    function* (input) {
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["secret_delivery"],
          messageRoles: [],
        })
        .pipe(
          Effect.mapError((cause) => new SecretDeliveryError({ reason: "load_failed", cause })),
        );
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (item?.type !== "secret_delivery") {
        return yield* new SecretDeliveryError({ reason: "not_found" });
      }
      const now = yield* Clock.currentTimeMillis;
      const itemExpiresAtMs = Date.parse(item.expiresAt);
      const storeName = yield* storeNameFor(input.threadId, input.turnItemId);
      if (!Number.isFinite(itemExpiresAtMs) || now > itemExpiresAtMs) {
        yield* removeLogged(storeName);
        return yield* new SecretDeliveryError({ reason: "expired" });
      }
      const stored = yield* store
        .get(storeName)
        .pipe(
          Effect.mapError((cause) => new SecretDeliveryError({ reason: "read_failed", cause })),
        );
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isNone(decoded)) {
        return yield* new SecretDeliveryError({ reason: "not_found" });
      }
      if (
        decoded.value.threadId !== input.threadId ||
        decoded.value.turnItemId !== input.turnItemId
      ) {
        return yield* new SecretDeliveryError({ reason: "not_found" });
      }
      if (now > decoded.value.expiresAt) {
        yield* removeLogged(storeName);
        return yield* new SecretDeliveryError({ reason: "expired" });
      }
      return {
        values: decoded.value.values,
        expiresAt: item.expiresAt,
      };
    },
  );

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    for (const name of names) {
      const stored = yield* store.get(name).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not inspect delivered secret during expiry sweep", {
            errorTag: error._tag,
          }).pipe(Effect.as(null)),
        ),
      );
      if (stored === null || Option.isNone(stored)) continue;
      const decoded = decodeStored(new TextDecoder().decode(stored.value));
      if (Option.isSome(decoded) && now <= decoded.value.expiresAt) continue;
      yield* removeLogged(name);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not sweep expired delivered secrets", cause),
    ),
    Effect.withSpan("SecretDeliveryService.sweepExpired"),
  );

  yield* sweepExpired;
  yield* sweepExpired.pipe(
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.delay("1 hour"),
    Effect.forkScoped,
  );

  return SecretDeliveryService.of({ deliver, read });
});

export const layer = Layer.effect(SecretDeliveryService, make);

const unavailableError = new SecretDeliveryError({ reason: "unavailable" });
const unavailableService = SecretDeliveryService.of({
  deliver: Effect.fn("SecretDeliveryService.deliver")(() => Effect.fail(unavailableError)),
  read: Effect.fn("SecretDeliveryService.read")(() => Effect.fail(unavailableError)),
});

export const orUnavailable: Effect.Effect<SecretDeliveryService["Service"]> = Effect.serviceOption(
  SecretDeliveryService,
).pipe(Effect.map(Option.getOrElse(() => unavailableService)));

export const makeSecretDeliveryWsRpcHandlers = (service: SecretDeliveryService["Service"]) => ({
  [SECRET_DELIVERY_WS_METHODS.read]: (input: SecretDeliveryReadInput) => service.read(input),
});
