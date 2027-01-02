import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type {
  AntigravityAppFolder,
  AntigravityStateLocation,
} from "./antigravityStateContainer.ts";
import {
  antigravitySessionBelongsToOtherWorkspace,
  removeAntigravitySessionFiles,
} from "../../provider/acp/AntigravitySessionFiles.ts";
import { antigravityAuthUsesBrowser } from "../../provider/antigravityAuthSupport.ts";
import type { AntigravityExecutable } from "../../provider/AntigravityInstallation.ts";

/**
 * Which runtime runs and where it keeps its sessions and its login. `managed` is T3's own `agy`,
 * which uses the profile T3 gives it. `cli` is a user's own `agy`, which uses the user's folder.
 */
export interface AntigravityRuntimeState {
  readonly runtime: "managed" | "cli";
  readonly root: string;
  readonly appFolder: AntigravityAppFolder;
}

// An own property, so a runtime wrapped with `{ ...runtime }` keeps its state.
const runtimeStateKey = Symbol("AntigravityRuntimeState");

export function bindAntigravityRuntimeState<T extends object>(
  runtime: T,
  state: AntigravityRuntimeState,
): T {
  return Object.assign(runtime, { [runtimeStateKey]: state });
}

export function readAntigravityRuntimeState(
  runtime: object | undefined,
): AntigravityRuntimeState | undefined {
  return (runtime as { readonly [runtimeStateKey]?: AntigravityRuntimeState } | undefined)?.[
    runtimeStateKey
  ];
}

const AntigravitySessionStateSchema = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.NonEmptyString,
    appFolder: Schema.Literals(["antigravity-acp", "antigravity-cli"]),
  }),
);
const encodeAntigravitySessionState = Schema.encodeSync(AntigravitySessionStateSchema);
const decodeAntigravitySessionState = Schema.decodeEffect(AntigravitySessionStateSchema);

const antigravitySessionStatePath = Effect.fnUntraced(function* (
  stateDir: string,
  sessionId: string,
) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)));
  return path.join(stateDir, "antigravity-session-states", `${key}.json`);
});

export const writeAntigravitySessionState = Effect.fn("writeAntigravitySessionState")(
  function* (input: {
    readonly stateDir: string;
    readonly sessionId: string;
    readonly state: AntigravityStateLocation;
  }) {
    const filePath = yield* antigravitySessionStatePath(input.stateDir, input.sessionId);
    yield* writeFileStringAtomically({
      filePath,
      contents: `${encodeAntigravitySessionState({
        root: input.state.root,
        appFolder: input.state.appFolder,
      })}\n`,
    });
  },
);

/** Records each session's state location once per process and location. */
export const makeAntigravitySessionStateRecorder = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { paths } = yield* ProviderHost.ProviderHost;
  const recorded = new Set<string>();
  return Effect.fn("recordAntigravitySessionState")(function* (
    sessionId: string,
    location: Effect.Effect<AntigravityStateLocation>,
  ) {
    const state = yield* location;
    const key = `${sessionId}\0${state.root}\0${state.appFolder}`;
    if (recorded.has(key)) return;
    yield* writeAntigravitySessionState({ stateDir: paths.stateDir, sessionId, state }).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderAdapterProtocolError({
            driver: ProviderDriverKind.make("antigravity"),
            detail: "Could not persist the Antigravity session state location.",
            cause,
          }),
      ),
    );
    recorded.add(key);
  });
});
export type AntigravitySessionStateRecorder = Effect.Success<
  typeof makeAntigravitySessionStateRecorder
>;

export type AntigravitySessionStateLookup =
  | { readonly _tag: "found"; readonly state: AntigravityStateLocation }
  | { readonly _tag: "missing" };

export const readAntigravitySessionState = Effect.fn("readAntigravitySessionState")(
  function* (input: { readonly stateDir: string; readonly sessionId: string }) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* antigravitySessionStatePath(input.stateDir, input.sessionId);
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.map((contents) => ({ _tag: "read" as const, contents })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ _tag: "missing" as const }),
      ),
    );
    if (raw._tag === "missing") {
      return { _tag: "missing" } satisfies AntigravitySessionStateLookup;
    }
    const state = yield* decodeAntigravitySessionState(raw.contents);
    return { _tag: "found", state } satisfies AntigravitySessionStateLookup;
  },
);

export const profileAntigravityRuntimeState = (
  profileDirectory: string,
): AntigravityRuntimeState => ({
  runtime: "managed",
  root: profileDirectory,
  appFolder: "antigravity-acp",
});

export function makeAntigravityLiveStateResolver(options: {
  readonly profileDirectory?: string | undefined;
  readonly runtimeState?: Effect.Effect<AntigravityRuntimeState> | undefined;
}):
  | ((
      runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"],
    ) => Effect.Effect<AntigravityRuntimeState>)
  | undefined {
  const defaultState =
    options.runtimeState ??
    (options.profileDirectory === undefined
      ? undefined
      : Effect.succeed(profileAntigravityRuntimeState(options.profileDirectory)));
  if (defaultState === undefined) return undefined;
  return (runtime) => {
    const bound = readAntigravityRuntimeState(runtime);
    return bound === undefined ? defaultState : Effect.succeed(bound);
  };
}

/** An `agy` outside T3's managed releases; a managed release keeps its state in the profile. */
const isUserAgy = (executable: Pick<AntigravityExecutable, "managedVersionDirectory">) =>
  executable.managedVersionDirectory === null;

export function antigravityRuntimeState(
  executable: Pick<AntigravityExecutable, "managedVersionDirectory">,
  input: {
    readonly profileDirectory: string;
    readonly userHome: string;
    readonly path: Path.Path;
  },
): AntigravityRuntimeState {
  return isUserAgy(executable)
    ? {
        runtime: "cli",
        root: input.path.join(input.userHome, ".gemini"),
        appFolder: "antigravity-cli",
      }
    : profileAntigravityRuntimeState(input.profileDirectory);
}

const PROFILE_FLAGS = new Set(["--gemini-dir", "--app-data-dir"]);

/**
 * Upstream points every `agy` at T3's profile, and marks a Google sign-in as an SSH session so the
 * CLI keeps it in that profile; the user's own `agy` keeps its own login, keyring and state.
 */
export const withUserAgyState = (
  executable: Pick<AntigravityExecutable, "managedVersionDirectory">,
  spawn: AcpSessionRuntime.AcpSpawnInput,
  baseEnv: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput => {
  if (!isUserAgy(executable)) return spawn;
  const { SSH_CONNECTION: _profileSsh, ...env } = spawn.env ?? {};
  return {
    ...spawn,
    args: spawn.args.filter(
      (arg, index) => !PROFILE_FLAGS.has(arg) && !PROFILE_FLAGS.has(spawn.args[index - 1] ?? ""),
    ),
    ...(spawn.env === undefined
      ? {}
      : {
          env:
            baseEnv.SSH_CONNECTION === undefined
              ? env
              : { ...env, SSH_CONNECTION: baseEnv.SSH_CONNECTION },
        }),
  };
};

/** The state a caller was given, or the managed profile's when it was given none. */
export const antigravityRuntimeStateOf = (options: {
  readonly profileDirectory: string;
  readonly runtimeState?: Effect.Effect<AntigravityRuntimeState> | undefined;
}) =>
  options.runtimeState ?? Effect.succeed(profileAntigravityRuntimeState(options.profileDirectory));

export const ANTIGRAVITY_CLI_TOKEN_FILE = "antigravity-oauth-token";
export const ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE = `${ANTIGRAVITY_CLI_TOKEN_FILE}-unified`;
export const ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER = `${ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE}-session`;

const UNIFIED_LOGIN_ENABLED = new Set(["", "1", "true", "on"]);

export interface AntigravityCliAccount {
  readonly key: string;
  readonly email: string | null;
}

const FlatToken = Schema.Struct({
  refresh_token: Schema.NonEmptyString,
  id_token_email: Schema.optional(Schema.Unknown),
});
const NestedToken = Schema.Struct({
  token: Schema.Struct({ refresh_token: Schema.NonEmptyString }),
  id_token_email: Schema.optional(Schema.Unknown),
});
const decodeCliToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([FlatToken, NestedToken])),
);

export const readAntigravityCliAccount = Effect.fn("readAntigravityCliAccount")(
  function* (
    tokenPath: string,
    services: {
      readonly digest: Digest.Digest["Service"];
      readonly fileSystem: FileSystem.FileSystem;
    },
  ) {
    const raw = yield* services.fileSystem.readFileString(tokenPath);
    const parsed = yield* decodeCliToken(raw);
    const refreshToken =
      "refresh_token" in parsed ? parsed.refresh_token : parsed.token.refresh_token;
    const key = yield* services.digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(refreshToken),
    );
    const email =
      typeof parsed.id_token_email === "string" && parsed.id_token_email.trim().length > 0
        ? parsed.id_token_email.trim().toLowerCase()
        : null;
    return { key, email } satisfies AntigravityCliAccount;
  },
  Effect.orElseSucceed((): AntigravityCliAccount | null => null),
);

export function isAntigravityAccountChanged(
  baseline: AntigravityCliAccount | null,
  current: AntigravityCliAccount | null,
): boolean {
  if (current === null) return false;
  if (baseline === null) return true;
  if (current.key === baseline.key) return false;
  return baseline.email === null || current.email !== baseline.email;
}

const readActiveAntigravityCliAccount = Effect.fn("readActiveAntigravityCliAccount")(function* (
  appDirectory: string,
  services: {
    readonly digest: Digest.Digest["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  },
) {
  const allowUnified = UNIFIED_LOGIN_ENABLED.has(
    (services.environment?.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  const useUnified =
    allowUnified &&
    (yield* services.fileSystem
      .exists(services.path.join(appDirectory, ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER))
      .pipe(Effect.orElseSucceed(() => false)));
  const tokenPath = services.path.join(
    appDirectory,
    useUnified ? ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE : ANTIGRAVITY_CLI_TOKEN_FILE,
  );
  return yield* readAntigravityCliAccount(tokenPath, services);
});

export interface AntigravityAccountTracking {
  readonly accountChanged: Effect.Effect<boolean>;
  readonly sharedProcessAccount: string | undefined;
}

export const makeAntigravityAccountTracking = Effect.fn("makeAntigravityAccountTracking")(
  function* (input: {
    readonly enabled: boolean;
    readonly spawnState: AntigravityRuntimeState;
    readonly authMethod: AntigravityAuthMethod;
    readonly environment?: NodeJS.ProcessEnv | undefined;
    readonly digest: Digest.Digest["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }): Effect.fn.Return<AntigravityAccountTracking> {
    if (
      !input.enabled ||
      input.spawnState.runtime !== "cli" ||
      !antigravityAuthUsesBrowser(input.authMethod)
    ) {
      return {
        accountChanged: Effect.succeed(false),
        sharedProcessAccount: undefined,
      };
    }
    const appDirectory = input.path.join(input.spawnState.root, input.spawnState.appFolder);
    const services = {
      digest: input.digest,
      fileSystem: input.fileSystem,
      path: input.path,
      environment: input.environment,
    };
    const baseline = yield* readActiveAntigravityCliAccount(appDirectory, services);
    return {
      accountChanged: readActiveAntigravityCliAccount(appDirectory, services).pipe(
        Effect.map((current) => isAntigravityAccountChanged(baseline, current)),
      ),
      sharedProcessAccount:
        baseline === null
          ? "none"
          : baseline.email === null
            ? `key:${baseline.key}`
            : `account:${baseline.key}:${baseline.email}`,
    };
  },
);

const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

/** The length-delimited fields of one protobuf message, or none when the bytes are not one. */
export function protobufFields(message: Uint8Array) {
  const fields: Array<{ readonly number: number; readonly bytes: Uint8Array }> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; scale < 2 ** 70; scale *= 128) {
      const byte = message[offset++];
      if (byte === undefined) return undefined;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
    return undefined;
  };
  while (offset < message.length) {
    const tag = varint();
    if (tag === undefined) return [];
    const wireType = tag % 8;
    if (wireType === 1) offset += 8;
    else if (wireType === 5) offset += 4;
    else if (wireType === 0 || wireType === 2) {
      const value = varint();
      if (value === undefined) return [];
      if (wireType === 0) continue;
      fields.push({ number: Math.floor(tag / 8), bytes: message.subarray(offset, offset + value) });
      offset += value;
    } else return [];
  }
  return offset === message.length ? fields : [];
}

const MAX_METADATA_BLOB_BYTES = 1024 * 1024;

class AntigravitySessionMetadataError extends Schema.TaggedError<AntigravitySessionMetadataError>()(
  "AntigravitySessionMetadataError",
  { cause: Schema.Defect() },
) {}

/**
 * The CLI's session log names its workspaces as `file://` URIs in field 1 -> field 1 and field 7
 * of its metadata. The log is read only as a regular file that no link stands in for.
 */
const readCliSessionWorkspaceUris = Effect.fn("readCliSessionWorkspaceUris")(function* (
  database: string,
  expectedSessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.realPath(path.dirname(database));
  if ((yield* fs.realPath(database)) !== path.join(folder, path.basename(database))) {
    return undefined;
  }
  if ((yield* fs.stat(database)).type !== "File") return undefined;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly data: unknown;
    }>`SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ${MAX_METADATA_BLOB_BYTES} LIMIT 2`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database, readonly: true })));
  if (rows.length !== 1) return undefined;
  const metadata = rows[0]?.data;
  if (!(metadata instanceof Uint8Array)) return undefined;
  return yield* Effect.try({
    try: () => {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const decode = (field: { readonly bytes: Uint8Array }) => decoder.decode(field.bytes).trim();
      const fields = protobufFields(metadata);
      const sessionId = fields
        .filter(({ number }) => number === 6)
        .map(decode)
        .find((id) => id.length > 0);
      if (sessionId !== undefined && sessionId !== expectedSessionId) return undefined;
      const uris = fields.flatMap((field) => {
        if (field.number === 7) return [decode(field)];
        if (field.number !== 1) return [];
        return protobufFields(field.bytes)
          .filter(({ number }) => number === 1)
          .map(decode);
      });
      // Newer CLIs name the same workspace in both fields.
      return [...new Set(uris.filter((uri) => uri.length > 0))];
    },
    catch: (cause) => new AntigravitySessionMetadataError({ cause }),
  });
});

const pathKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  const resolved = yield* fs
    .realPath(target)
    .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
});

const cliSessionOpenedIn = Effect.fn("cliSessionOpenedIn")(function* (
  database: string,
  sessionId: string,
  cwd: string,
) {
  const path = yield* Path.Path;
  const workspaces = yield* readCliSessionWorkspaceUris(database, sessionId);
  if (workspaces === undefined) return false;
  const uri = (yield* path.toFileUrl(cwd)).href;
  return workspaces.length === 1 && workspaces[0] === uri;
});

/** Workspace check covering managed profiles, user-installed `agy`, and launch-hook runtimes. */
export const antigravityRuntimeSessionBelongsToOtherWorkspace = Effect.fn(
  "antigravityRuntimeSessionBelongsToOtherWorkspace",
)(
  function* (input: {
    readonly state: AntigravityRuntimeState | undefined;
    readonly profileDirectory: string | undefined;
    readonly sessionId: string;
    readonly cwd: string;
  }) {
    if (input.state?.runtime !== "cli") {
      const profileDirectory = input.state?.root ?? input.profileDirectory;
      if (profileDirectory === undefined) return false;
      return yield* antigravitySessionBelongsToOtherWorkspace({
        profileDirectory,
        sessionId: input.sessionId,
        cwd: input.cwd,
      });
    }
    if (!isNativeSessionId(input.sessionId)) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const database = path.join(
      input.state.root,
      input.state.appFolder,
      "conversations",
      `${input.sessionId}.db`,
    );
    const workspaces = yield* readCliSessionWorkspaceUris(database, input.sessionId);
    if (workspaces === undefined || workspaces.length === 0) return false;
    const cwdKey = yield* pathKey(fs, path, input.cwd);
    for (const uri of workspaces) {
      const url = URL.parse(uri);
      if (url === null) return false;
      const workspacePath = yield* path.fromFileUrl(url);
      if ((yield* pathKey(fs, path, workspacePath)) === cwdKey) return false;
    }
    return true;
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Call after the process closes. The CLI keeps its sessions among the user's own, so only a
 * session whose log names the caller's unique temporary cwd is removed.
 */
export const removeAntigravityRuntimeSessionFiles = Effect.fn(
  "removeAntigravityRuntimeSessionFiles",
)(
  function* (input: {
    readonly runtimeState: Effect.Effect<AntigravityRuntimeState>;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    const state = yield* input.runtimeState;
    const { sessionId, cwd } = input;
    if (state.runtime !== "cli") {
      return yield* removeAntigravitySessionFiles({ profileDirectory: state.root, sessionId, cwd });
    }
    if (sessionId === undefined || !isNativeSessionId(sessionId)) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = path.join(state.root, state.appFolder);
    const base = path.join(appDirectory, "conversations", sessionId);
    if (!(yield* cliSessionOpenedIn(`${base}.db`, sessionId, cwd))) return;
    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* fs.remove(path.join(appDirectory, "annotations", `${sessionId}.pbtxt`), { force: true });
    yield* fs.remove(path.join(appDirectory, "brain", sessionId), { recursive: true, force: true });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);
