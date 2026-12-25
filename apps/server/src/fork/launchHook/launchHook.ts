import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { CodexSettings } from "@t3tools/contracts/settings";
import type { CustomModelSetting } from "@t3tools/contracts/model";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  providerModelsFromSettings,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@t3tools/provider-core/server/snapshotProbe";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  withUserAgyState,
  type AntigravityRuntimeState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";

export const LAUNCH_HOOK_ENV = "T3CODE_LAUNCH_HOOK";
export const AGENT_LAUNCH_HOOK_ENV = "AGENT_LAUNCH_HOOK";

const DEFAULT_PREPARE_TIMEOUT_MS = 15_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_AFTER_SECONDS = 30;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 300_000;

export const LaunchHookProvider = Schema.Literals(["claude", "codex", "agy"]);
export type LaunchHookProvider = typeof LaunchHookProvider.Type;

export const LaunchHookLane = Schema.Literals(["long", "short", "call"]);
export type LaunchHookLane = typeof LaunchHookLane.Type;

export const LaunchHookMount = Schema.Struct({
  src: Schema.NonEmptyString,
  dst: Schema.NonEmptyString,
  rw: Schema.Boolean,
});
export type LaunchHookMount = typeof LaunchHookMount.Type;

export interface LaunchHookPrepareInput {
  readonly v: 1;
  readonly session_id: string;
  readonly provider: LaunchHookProvider;
  readonly lane: LaunchHookLane;
  readonly model?: string | undefined;
  readonly cwd: string;
  readonly mode: "host";
  readonly ephemeral: boolean;
  readonly command_kind?: "acp" | undefined;
  readonly resume_id?: string | undefined;
  readonly fork_source_dir?: string | undefined;
}

const LaunchHookPrepareOutputSchema = Schema.Struct({
  v: Schema.Literal(1),
  lease_id: Schema.NonEmptyString,
  lease_epoch: Schema.Number,
  host_config_dir: Schema.NonEmptyString,
  mounts: Schema.Array(LaunchHookMount),
  env: Schema.Record(Schema.String, Schema.String),
  extra_args: Schema.Array(Schema.String),
});
export type LaunchHookPrepareOutput = typeof LaunchHookPrepareOutputSchema.Type;
const decodePrepareOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LaunchHookPrepareOutputSchema),
);

const LaunchHookNoAccountPayloadSchema = Schema.Struct({
  error: Schema.Literal("no_available_account"),
  retry_after_s: Schema.optional(Schema.NullOr(Schema.Number)),
});
const decodeNoAccountPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(LaunchHookNoAccountPayloadSchema),
);
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface LaunchHookReportPayload {
  readonly rate_limit?: Readonly<Record<string, unknown>> | undefined;
  readonly error_kind?: string | undefined;
}

export interface LaunchHookReleaseInput {
  readonly v: 1;
  readonly lease_id: string;
  readonly lease_epoch: number;
  readonly reason: string;
  readonly native_session_id?: string | undefined;
  readonly report?: LaunchHookReportPayload | undefined;
}

export interface LaunchHookPreparedSession {
  readonly sessionId: string;
  readonly provider: LaunchHookProvider;
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly hostConfigDir: string;
  readonly mounts: ReadonlyArray<LaunchHookMount>;
  readonly env: Readonly<Record<string, string>>;
  readonly extraArgs: ReadonlyArray<string>;
}

export const LaunchHookSessionContext = Context.Reference<LaunchHookPreparedSession | undefined>(
  "@t3tools/server/fork/launchHook/LaunchHookSessionContext",
  { defaultValue: () => undefined },
);

export class LaunchHookNoAvailableAccountError extends Schema.TaggedError<LaunchHookNoAvailableAccountError>()(
  "LaunchHookNoAvailableAccountError",
  {
    provider: LaunchHookProvider,
    retryAfterSeconds: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class LaunchHookCommandError extends Schema.TaggedError<LaunchHookCommandError>()(
  "LaunchHookCommandError",
  {
    subcommand: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Launch hook ${this.subcommand} failed: ${this.detail}`;
  }
}

export type LaunchHookError = LaunchHookNoAvailableAccountError | LaunchHookCommandError;

const isLaunchHookNoAvailableAccountError = Schema.is(LaunchHookNoAvailableAccountError);

export function findLaunchHookNoAvailableAccountError(
  error: unknown,
  seen = new Set<unknown>(),
): LaunchHookNoAvailableAccountError | undefined {
  if (error === null || error === undefined || seen.has(error)) return undefined;
  seen.add(error);
  if (isLaunchHookNoAvailableAccountError(error)) return error;
  if (Predicate.hasProperty(error, "cause")) {
    return findLaunchHookNoAvailableAccountError(error.cause, seen);
  }
  return undefined;
}

export function launchHookNoAvailableAccountFailure(
  error: LaunchHookNoAvailableAccountError,
  now: DateTime.Utc,
): OrchestrationV2ProviderFailure {
  const seconds = Math.max(1, Math.ceil(error.retryAfterSeconds));
  const resetAt = DateTime.formatIso(DateTime.add(now, { seconds }));
  return makeProviderFailure({
    cause: error,
    class: "usage_limit",
    code: "no_available_account",
    retryable: true,
    resetAt,
    message: `No healthy ${error.provider} account is currently available. Will retry after ${seconds}s.`,
  });
}

export function launchHookRetryDelayMs(cause: Cause.Cause<unknown>): number | undefined {
  const found = Cause.findErrorOption(cause).pipe(
    Option.flatMap((error) => Option.fromNullishOr(findLaunchHookNoAvailableAccountError(error))),
  );
  if (Option.isNone(found)) return undefined;
  const rawMs = Math.ceil(found.value.retryAfterSeconds * 1_000);
  return Math.max(MIN_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS, rawMs));
}

function splitCommandTokens(raw: string): ReadonlyArray<string> {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export type LaunchHookCommandSpec = readonly [
  command: string,
  ...prefixArgs: ReadonlyArray<string>,
];

function readRawLaunchHookCommand(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[LAUNCH_HOOK_ENV]?.trim() || env[AGENT_LAUNCH_HOOK_ENV]?.trim();
  return raw ? raw : undefined;
}

export const resolveLaunchHookCommand = Effect.fn("launchHook.resolveCommand")(function* (
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<LaunchHookCommandSpec | undefined> {
  const raw = readRawLaunchHookCommand(env);
  if (raw === undefined) return undefined;
  if (!/\s/.test(raw)) {
    return [raw];
  }
  const existsAsLiteralPath = yield* FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.exists(raw)),
    Effect.provide(NodeServices.layer),
    Effect.orElseSucceed(() => false),
  );
  if (existsAsLiteralPath) {
    return [raw];
  }
  const tokens = splitCommandTokens(raw);
  if (tokens.length === 0) return undefined;
  const [command, ...prefixArgs] = tokens;
  return [command!, ...prefixArgs];
});

export function isLaunchHookEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = readRawLaunchHookCommand(env);
  if (raw === undefined) return false;
  return !/\s/.test(raw) || splitCommandTokens(raw).length > 0;
}

/** Aligns per-instance env launch-hook variables to the host process environment. */
export function withHostLaunchHookEnvironment(
  instanceEnvironment: NodeJS.ProcessEnv,
  hostEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const {
    [LAUNCH_HOOK_ENV]: _ignoredLaunchHook,
    [AGENT_LAUNCH_HOOK_ENV]: _ignoredAgentLaunchHook,
    ...rest
  } = instanceEnvironment;
  return {
    ...rest,
    ...(hostEnvironment[LAUNCH_HOOK_ENV] === undefined
      ? {}
      : { [LAUNCH_HOOK_ENV]: hostEnvironment[LAUNCH_HOOK_ENV] }),
    ...(hostEnvironment[AGENT_LAUNCH_HOOK_ENV] === undefined
      ? {}
      : { [AGENT_LAUNCH_HOOK_ENV]: hostEnvironment[AGENT_LAUNCH_HOOK_ENV] }),
  };
}

export const EXTERNAL_LAUNCH_HOOK_AUTH = {
  status: "authenticated" as const,
  type: "external-launch-hook",
  label: "External launch hook",
} satisfies ServerProvider["auth"];

/**
 * Points CLI config/home env vars at a nonexistent child inside a fresh 0o700 scoped temp dir
 * so bare startup probes neither read default user directories nor collide in shared `/tmp`.
 */
export const makeLaunchHookIsolatedProbeEnvironment = Effect.fn(
  "launchHook.makeIsolatedProbeEnvironment",
)(function* (
  provider: "claude" | "codex",
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, LaunchHookCommandError, Scope.Scope> {
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const privateTempDir = yield* fs
      .makeTempDirectoryScoped({
        prefix: `t3code-launch-hook-probe-${provider}-`,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new LaunchHookCommandError({
              subcommand: "probe-env",
              exitCode: null,
              detail: `Failed to create isolated ${provider} probe directory: ${cause.message}`,
              cause,
            }),
        ),
      );
    const probeDir = path.join(privateTempDir, "empty");
    if (provider === "claude") {
      return { ...environment, CLAUDE_CONFIG_DIR: probeDir };
    }
    return { ...environment, CODEX_HOME: probeDir };
  }).pipe(Effect.provide(NodeServices.layer));
});

const CodexCatalogAdapterSchema = Schema.Struct({
  codex: Schema.optional(Schema.Struct({ minVersion: Schema.optional(Schema.NonEmptyString) })),
});
const decodeCodexCatalogAdapter = Schema.decodeUnknownOption(CodexCatalogAdapterSchema);

/**
 * Supplies bundled/cached Codex catalog models when the external launch hook skips the bare
 * `codex app-server` startup probe so the UI still has selectable Codex models.
 */
export function launchHookCodexFallbackModels(
  draft: ServerProviderDraft,
  catalog: ModelCatalog.ProviderCatalog | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
  env: NodeJS.ProcessEnv,
): ServerProviderDraft {
  if (
    !isLaunchHookEnabled(env) ||
    draft.status !== "ready" ||
    catalog === undefined ||
    draft.models.some((model) => !model.isCustom)
  ) {
    return draft;
  }
  const version = draft.version?.replace(/^v/, "");
  const hasSemver = version !== undefined && parseSemver(version) !== null;
  const builtInModels = catalog.models.flatMap((entry) => {
    const minVersion = Option.getOrUndefined(decodeCodexCatalogAdapter(entry.adapter ?? {}))?.codex
      ?.minVersion;
    if (
      hasSemver &&
      minVersion !== undefined &&
      parseSemver(minVersion) !== null &&
      compareSemverVersions(version, minVersion) < 0
    ) {
      return [];
    }
    return [ModelCatalog.catalogServerModel(catalog, entry)];
  });
  return {
    ...draft,
    models: providerModelsFromSettings(builtInModels, customModels, null),
    modelsIncomplete: true,
  };
}

const CODEX_VERSION_PATTERN = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/u;

/**
 * Checks Codex CLI availability with `codex --version` against an isolated nonexistent CODEX_HOME
 * instead of spawning bare `codex app-server` against the user's default `~/.codex`.
 */
export const checkCodexProviderStatusWithLaunchHook = Effect.fn(
  "launchHook.checkCodexProviderStatus",
)(function* (input: {
  readonly codexSettings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly checkedAt: string;
  readonly presentation: ServerProviderPresentation;
  readonly models: ReadonlyArray<ServerProvider["models"][number]>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly managedAuth?: ServerProvider["auth"] | undefined;
}): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const versionResult = yield* Effect.scoped(
    makeLaunchHookIsolatedProbeEnvironment("codex", input.environment).pipe(
      Effect.flatMap((isolatedEnv) =>
        resolveSpawnCommand(input.codexSettings.binaryPath, ["--version"], {
          env: isolatedEnv,
          extendEnv: true,
        }).pipe(
          Effect.flatMap((spawnCommand) =>
            spawnAndCollect(
              input.codexSettings.binaryPath,
              ChildProcess.make(spawnCommand.command, spawnCommand.args, {
                cwd: process.cwd(),
                env: isolatedEnv,
                extendEnv: true,
                forceKillAfter: "2 seconds",
                shell: spawnCommand.shell,
              }),
            ),
          ),
        ),
      ),
      Effect.timeoutOption(
        resolveProviderProbeTimeoutMs("codex", DEFAULT_TIMEOUT_MS, input.environment),
      ),
      Effect.result,
    ),
  );
  if (Result.isFailure(versionResult)) {
    const installed = !isCommandMissingCause(versionResult.failure);
    return buildServerProvider({
      presentation: input.presentation,
      enabled: input.codexSettings.enabled,
      checkedAt: input.checkedAt,
      models: input.models,
      skills: [],
      probe: {
        installed,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? "Failed to execute Codex CLI version check."
          : `Could not start Codex CLI (\`${input.codexSettings.binaryPath}\`). Check Settings → Providers → Codex → Binary path on the server.` +
            (input.codexSettings.binaryPath === "codex"
              ? " Installing ChatGPT or Codex desktop may not add codex to PATH."
              : " Make sure the configured executable exists and can be run."),
      },
    });
  }
  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: input.presentation,
      enabled: input.codexSettings.enabled,
      checkedAt: input.checkedAt,
      models: input.models,
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Timed out while checking Codex CLI status.",
      },
    });
  }
  const versionOutput = versionResult.success.value;
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: input.presentation,
      enabled: input.codexSettings.enabled,
      checkedAt: input.checkedAt,
      models: input.models,
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Codex CLI is installed but failed to run.",
      },
    });
  }
  const version = CODEX_VERSION_PATTERN.exec(versionOutput.stdout)?.[1] ?? null;
  return buildServerProvider({
    presentation: input.presentation,
    enabled: input.codexSettings.enabled,
    checkedAt: input.checkedAt,
    models: input.models,
    skills: [],
    slashCommands: input.slashCommands,
    probe: {
      installed: true,
      version,
      status: "ready",
      auth: input.managedAuth ?? EXTERNAL_LAUNCH_HOOK_AUTH,
    },
  });
});

export function mapDriverToLaunchHookProvider(
  driver: ProviderDriverKind,
): LaunchHookProvider | undefined {
  switch (driver) {
    case "claudeAgent":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "agy";
    default:
      return undefined;
  }
}

export interface LaunchHookProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type LaunchHookSubprocessRunner = (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}) => Effect.Effect<LaunchHookProcessResult, LaunchHookCommandError>;

const defaultLaunchHookSubprocessRunner: LaunchHookSubprocessRunner = ({
  command,
  args,
  stdin,
  env,
  timeoutMs,
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const stdinBytes = new TextEncoder().encode(stdin);
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          env,
          extendEnv: false,
          shell: false,
          detached: false,
          stdin: Stream.make(stdinBytes),
          forceKillAfter: "2 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { code: Number(exitCode), stdout, stderr } satisfies LaunchHookProcessResult;
    }),
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.mapError(
      (cause) =>
        new LaunchHookCommandError({
          subcommand: args.at(-1) ?? command,
          exitCode: null,
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    ),
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          new LaunchHookCommandError({
            subcommand: args.at(-1) ?? command,
            exitCode: null,
            detail: `Timed out after ${timeoutMs}ms`,
          }),
        ),
    }),
  );

function parseNoAvailableAccountStderr(stderr: string): number | undefined {
  const trimmed = stderr.trim();
  if (trimmed.length === 0) return undefined;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).toReversed()];
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    const decoded = decodeNoAccountPayload(line);
    if (Option.isSome(decoded)) {
      const retry = decoded.value.retry_after_s;
      return typeof retry === "number" && Number.isFinite(retry) && retry > 0
        ? retry
        : DEFAULT_RETRY_AFTER_SECONDS;
    }
  }
  return undefined;
}

export const runLaunchHookPrepare = Effect.fn("launchHook.prepare")(function* (input: {
  readonly hookCommand: LaunchHookCommandSpec;
  readonly payload: LaunchHookPrepareInput;
  readonly env: NodeJS.ProcessEnv;
  readonly runner?: LaunchHookSubprocessRunner | undefined;
  readonly timeoutMs?: number | undefined;
}): Effect.fn.Return<LaunchHookPreparedSession, LaunchHookError> {
  const [command, ...prefixArgs] = input.hookCommand;
  const run = input.runner ?? defaultLaunchHookSubprocessRunner;
  const payload: LaunchHookPrepareInput =
    input.payload.provider === "agy" && input.payload.command_kind === undefined
      ? { ...input.payload, command_kind: "acp" }
      : input.payload;
  const result = yield* run({
    command,
    args: [...prefixArgs, "prepare"],
    stdin: `${encodeJsonString(payload)}\n`,
    env: input.env,
    timeoutMs: input.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    const retryAfterSeconds = parseNoAvailableAccountStderr(result.stderr);
    if (retryAfterSeconds !== undefined) {
      return yield* new LaunchHookNoAvailableAccountError({
        provider: input.payload.provider,
        retryAfterSeconds,
        detail: `No available ${input.payload.provider} account (retry after ${Math.ceil(retryAfterSeconds)}s).`,
      });
    }
    return yield* new LaunchHookCommandError({
      subcommand: "prepare",
      exitCode: result.code,
      detail: result.stderr.trim() || `Exited with status ${result.code ?? "signal"}.`,
    });
  }
  const parsed = yield* decodePrepareOutput(result.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new LaunchHookCommandError({
          subcommand: "prepare",
          exitCode: 0,
          detail: "Invalid JSON payload returned by prepare.",
          cause,
        }),
    ),
  );
  return {
    sessionId: input.payload.session_id,
    provider: input.payload.provider,
    leaseId: parsed.lease_id,
    leaseEpoch: parsed.lease_epoch,
    hostConfigDir: parsed.host_config_dir,
    mounts: parsed.mounts,
    env: parsed.env,
    extraArgs: parsed.extra_args,
  } satisfies LaunchHookPreparedSession;
});

export const runLaunchHookRelease = Effect.fn("launchHook.release")(function* (input: {
  readonly hookCommand: LaunchHookCommandSpec;
  readonly payload: LaunchHookReleaseInput;
  readonly env: NodeJS.ProcessEnv;
  readonly runner?: LaunchHookSubprocessRunner | undefined;
  readonly timeoutMs?: number | undefined;
}): Effect.fn.Return<void, LaunchHookCommandError> {
  const [command, ...prefixArgs] = input.hookCommand;
  const run = input.runner ?? defaultLaunchHookSubprocessRunner;
  const result = yield* run({
    command,
    args: [...prefixArgs, "release"],
    stdin: `${encodeJsonString(input.payload)}\n`,
    env: input.env,
    timeoutMs: input.timeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    return yield* new LaunchHookCommandError({
      subcommand: "release",
      exitCode: result.code,
      detail: result.stderr.trim() || `Exited with status ${result.code ?? "signal"}.`,
    });
  }
});

/**
 * Acquires an ephemeral launch-hook lease (defaulting to the `call` lane) scoped to the current
 * Effect Scope and releases it automatically on scope exit (after any inner child-process
 * finalizers finish).
 */
export const acquireEphemeralLaunchHookSession = Effect.fn("launchHook.acquireEphemeralSession")(
  function* (input: {
    readonly provider: LaunchHookProvider;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv | undefined;
    readonly lane?: LaunchHookLane | undefined;
    readonly model?: string | undefined;
    readonly runner?: LaunchHookSubprocessRunner | undefined;
    readonly timeoutMs?: number | undefined;
  }): Effect.fn.Return<LaunchHookPreparedSession | undefined, LaunchHookError, Scope.Scope> {
    if (input.env === undefined) return undefined;
    const hookCommand = yield* resolveLaunchHookCommand(input.env);
    if (hookCommand === undefined) return undefined;
    const env = input.env;
    const model = input.model?.trim();
    const ephemeralId = yield* SecureRandom.SecureRandom.pipe(
      Effect.flatMap((random) => random.uuidV4()),
      Effect.provide(NodeCrypto.layer),
    );
    return yield* Effect.acquireRelease(
      runLaunchHookPrepare({
        hookCommand,
        payload: {
          v: 1,
          session_id: `t3code-ephemeral-${input.provider}-${ephemeralId}`,
          provider: input.provider,
          lane: input.lane ?? "call",
          ...(model ? { model } : {}),
          cwd: input.cwd,
          mode: "host",
          ephemeral: true,
        },
        env,
        ...(input.runner === undefined ? {} : { runner: input.runner }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      }),
      (prepared, exit) =>
        runLaunchHookRelease({
          hookCommand,
          payload: {
            v: 1,
            lease_id: prepared.leaseId,
            lease_epoch: prepared.leaseEpoch,
            reason: Exit.isSuccess(exit) ? "normal" : "error",
          },
          env,
          ...(input.runner === undefined ? {} : { runner: input.runner }),
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("launch-hook.ephemeral-release-failed", {
              provider: prepared.provider,
              leaseId: prepared.leaseId,
              leaseEpoch: prepared.leaseEpoch,
              cause,
            }),
          ),
        ),
    );
  },
);

/**
 * Runs a scoped probe under an ephemeral `call`-lane launch-hook lease, stopping inner resources
 * before releasing the lease and returning `undefined` on any hook or probe failure.
 */
export const runWithEphemeralLaunchHookSession = Effect.fn("launchHook.runWithEphemeralSession")(
  function* <A, E, R>(input: {
    readonly provider: LaunchHookProvider;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly lane?: LaunchHookLane | undefined;
    readonly model?: string | undefined;
    readonly timeoutMs: number;
    readonly run: () => Effect.Effect<A, E, R | Scope.Scope>;
    readonly runner?: LaunchHookSubprocessRunner | undefined;
  }) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const launchHookSession = yield* acquireEphemeralLaunchHookSession({
          provider: input.provider,
          cwd: input.cwd,
          env: input.env,
          ...(input.lane === undefined ? {} : { lane: input.lane }),
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.runner === undefined ? {} : { runner: input.runner }),
        });
        if (launchHookSession === undefined) return undefined;
        return yield* input.run().pipe(
          Effect.provideService(LaunchHookSessionContext, launchHookSession),
          Effect.timeoutOrElse({
            duration: Duration.millis(input.timeoutMs),
            orElse: () => Effect.fail("ephemeral-probe-timeout" as const),
          }),
          Effect.scoped,
        );
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("launch-hook.ephemeral-probe-failed", {
          provider: input.provider,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
  },
);

/**
 * Runs a scoped operation under an ephemeral `call`-lane launch-hook lease when configured, or
 * directly with `undefined` when unset. Inner resources finalize before the lease is released,
 * and hook acquisition failures map through `mapHookError`.
 */
export const withOptionalEphemeralLaunchHookSession = Effect.fn(
  "launchHook.withOptionalEphemeralSession",
)(function* <A, E, EHook, R>(input: {
  readonly provider: LaunchHookProvider;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly lane?: LaunchHookLane | undefined;
  readonly model?: string | undefined;
  readonly mapHookError: (error: LaunchHookError) => EHook;
  readonly run: (
    session: LaunchHookPreparedSession | undefined,
  ) => Effect.Effect<A, E, R | Scope.Scope>;
  readonly runner?: LaunchHookSubprocessRunner | undefined;
  readonly timeoutMs?: number | undefined;
}): Effect.fn.Return<A, E | EHook, Exclude<R, Scope.Scope>> {
  if (input.env === undefined || !isLaunchHookEnabled(input.env)) {
    return yield* Effect.scoped(input.run(undefined));
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const launchHookSession = yield* acquireEphemeralLaunchHookSession({
        provider: input.provider,
        cwd: input.cwd,
        env: input.env,
        ...(input.lane === undefined ? {} : { lane: input.lane }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.runner === undefined ? {} : { runner: input.runner }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      }).pipe(Effect.mapError(input.mapHookError));
      return yield* Effect.scoped(
        input
          .run(launchHookSession)
          .pipe(Effect.provideService(LaunchHookSessionContext, launchHookSession)),
      );
    }),
  );
});

/**
 * Wraps a provider command with bwrap bind mounts when the launch hook returned mounts.
 * Callers run this BEFORE AgentScope.wrap so AgentScope (`systemd-run --scope`) stays outer
 * and `bwrap` stays inner.
 */
export function applyLaunchHookCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly session: LaunchHookPreparedSession | undefined;
  readonly bwrapCommand?: string | undefined;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const { command, args, session } = input;
  if (session === undefined) return { command, args };
  const combinedArgs = session.extraArgs.length === 0 ? args : [...args, ...session.extraArgs];
  if (session.mounts.length === 0) {
    return { command, args: combinedArgs };
  }
  const mountArgs: Array<string> = [];
  for (const mount of session.mounts) {
    mountArgs.push(mount.rw ? "--bind" : "--ro-bind", mount.src, mount.dst);
  }
  return {
    command: input.bwrapCommand ?? "bwrap",
    args: [
      "--dev-bind",
      "/",
      "/",
      ...mountArgs,
      "--die-with-parent",
      "--",
      command,
      ...combinedArgs,
    ],
  };
}

interface LaunchHookSpawnOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly resolveEnv?: NodeJS.ProcessEnv | undefined;
  readonly session?: LaunchHookPreparedSession | undefined;
  readonly preserveTrailingDash?: boolean | undefined;
}

/**
 * Resolves a spawn command and shapes launch-hook wrapping, `extendEnv`, `shell`, and optional
 * trailing positional `"-"` placement so callers do not inline fork spawn options.
 */
export const resolveLaunchHookSpawnCommand = Effect.fn("launchHook.resolveSpawnCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: LaunchHookSpawnOptions,
) {
  const session = "session" in options ? options.session : yield* LaunchHookSessionContext;
  const hasTrailingDash =
    session !== undefined && options.preserveTrailingDash === true && args.at(-1) === "-";
  const resolveArgs = hasTrailingDash ? args.slice(0, -1) : args;
  const spawnCommand = yield* resolveSpawnCommand(command, resolveArgs, {
    env: session !== undefined ? options.env : (options.resolveEnv ?? options.env),
    ...(session !== undefined ? { extendEnv: false } : {}),
  });
  const hooked = applyLaunchHookCommand({
    command: spawnCommand.command,
    args: spawnCommand.args,
    session,
  });
  return {
    command: hooked.command,
    args: hasTrailingDash ? [...hooked.args, "-"] : hooked.args,
    options: {
      env: options.env,
      ...(session !== undefined ? { extendEnv: false as const } : {}),
      shell: hooked.command === spawnCommand.command ? spawnCommand.shell : false,
    },
  };
});

/**
 * Keeps CODEX_HOME unset when the launch hook is active (preserving trust hashes on the
 * standard `$HOME/.codex` bind mount), then applies hook-supplied env overrides.
 */
export function applyLaunchHookCodexEnvironment(
  environment: NodeJS.ProcessEnv,
  session: LaunchHookPreparedSession | undefined,
): NodeJS.ProcessEnv {
  if (session === undefined) return environment;
  const { CODEX_HOME: _suppressedCodexHome, ...rest } = environment;
  return { ...rest, ...session.env };
}

/** Clears inherited CLAUDE_CONFIG_DIR before applying hook env overrides. */
export function applyLaunchHookClaudeEnvironment(
  environment: NodeJS.ProcessEnv,
  session: LaunchHookPreparedSession | undefined,
): NodeJS.ProcessEnv {
  if (session === undefined) return environment;
  const { CLAUDE_CONFIG_DIR: _suppressedClaudeConfigDir, ...rest } = environment;
  return { ...rest, ...session.env };
}

/** Points host-side Claude readers/workers (outside bwrap) at the real host_config_dir. */
export function claudeHostEnvironment(
  environment: NodeJS.ProcessEnv,
  session: LaunchHookPreparedSession | undefined,
): NodeJS.ProcessEnv {
  if (session === undefined) return environment;
  return { ...environment, CLAUDE_CONFIG_DIR: session.hostConfigDir };
}

/**
 * Suppresses custom `--gemini-dir`/`--app-data-dir` flags and profile `GEMINI_HOME`/synthetic
 * `SSH_CONNECTION`, merges hook env, and wraps the command with `bwrap` mounts so
 * AcpSessionRuntime then wraps `bwrap` inside `AgentScope`.
 */
export function applyLaunchHookAntigravitySpawn(
  spawn: AcpSessionRuntime.AcpSpawnInput,
  baseEnv: NodeJS.ProcessEnv,
  session: LaunchHookPreparedSession | undefined,
): AcpSessionRuntime.AcpSpawnInput {
  if (session === undefined) return spawn;
  const unprofiled = withUserAgyState(
    { managedVersionDirectory: null },
    { ...spawn, env: spawn.env ?? {} },
    baseEnv,
  );
  const { GEMINI_HOME: _profileGeminiHome, ...cleanEnv } = unprofiled.env ?? {};
  const wrapped = applyLaunchHookCommand({
    command: unprofiled.command,
    args: unprofiled.args,
    session,
  });
  return {
    ...unprofiled,
    command: wrapped.command,
    args: wrapped.args,
    env: { ...cleanEnv, ...session.env },
  };
}

export function launchHookAntigravityRuntimeState(
  session: LaunchHookPreparedSession,
): AntigravityRuntimeState {
  return {
    runtime: "cli",
    root: session.hostConfigDir,
    appFolder: "antigravity-cli",
  };
}

/** Forces per-thread Codex sessions when the external launch hook is enabled. */
export function codexCapabilitiesWithLaunchHook(
  capabilities: OrchestrationV2ProviderCapabilities,
  env: NodeJS.ProcessEnv,
): OrchestrationV2ProviderCapabilities {
  if (!isLaunchHookEnabled(env)) return capabilities;
  return {
    ...capabilities,
    sessions: {
      ...capabilities.sessions,
      supportsMultipleProviderThreadsPerSession: false,
    },
  };
}

/**
 * Prevents a thread that previously used a shared instance session ID from reusing it once
 * the adapter requires per-thread sessions (e.g., Codex with external launch hook enabled).
 */
export function resolveReusableProviderSessionId(input: {
  readonly existingProviderSessionId: ProviderSessionId | null | undefined;
  readonly sharedProviderSessionId: ProviderSessionId;
  readonly supportsMultipleProviderThreads: boolean;
}): ProviderSessionId | undefined {
  const existing = input.existingProviderSessionId;
  if (existing == null) return undefined;
  if (!input.supportsMultipleProviderThreads && existing === input.sharedProviderSessionId) {
    return undefined;
  }
  return existing;
}

const PersistedHostConfigDirSchema = Schema.fromJsonString(
  Schema.Struct({
    provider: LaunchHookProvider,
    hostConfigDir: Schema.NonEmptyString,
    providerSessionId: Schema.optional(Schema.NonEmptyString),
    nativeSessionId: Schema.optional(Schema.NonEmptyString),
  }),
);
const encodePersistedHostConfigDir = Schema.encodeSync(PersistedHostConfigDirSchema);
const decodePersistedHostConfigDir = Schema.decodeUnknownOption(PersistedHostConfigDirSchema);

const LAUNCH_HOOK_SESSION_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const LAUNCH_HOOK_SESSION_RECORD_MAX_ENTRIES = 10_000;

const sha256Hex = (value: string): Effect.Effect<string> =>
  Digest.Digest.pipe(
    Effect.flatMap((digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(value))),
    Effect.provide(NodeCrypto.layerDigest),
  );

const hostConfigDirRecordPath = Effect.fnUntraced(function* (stateDir: string, key: string) {
  const path = yield* Path.Path;
  const hash = yield* sha256Hex(key);
  return path.join(stateDir, "launch-hook-sessions", `${hash}.json`);
});

/**
 * Removes corrupt, dangling (missing hostConfigDir), expired, and excess non-active
 * host_config_dir JSON records under `<stateDir>/launch-hook-sessions`.
 */
export const pruneLaunchHookHostConfigDirs = Effect.fn("launchHook.pruneHostConfigDirs")(
  function* (input: {
    readonly stateDir: string;
    readonly isSessionActive?: ((providerSessionId: string) => boolean) | undefined;
    readonly maxAgeMs?: number | undefined;
    readonly maxEntries?: number | undefined;
  }): Effect.fn.Return<number, never, FileSystem.FileSystem> {
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.join(input.stateDir, "launch-hook-sessions");
      const maxAgeMs = input.maxAgeMs ?? LAUNCH_HOOK_SESSION_RECORD_MAX_AGE_MS;
      const maxEntries = Math.max(0, input.maxEntries ?? LAUNCH_HOOK_SESSION_RECORD_MAX_ENTRIES);
      const isSessionActive = input.isSessionActive;
      const entries = yield* fs.readDirectory(dir).pipe(Effect.option);
      if (Option.isNone(entries)) return 0;

      const statMtimeMs = (info: FileSystem.File.Info): number =>
        Option.map(info.mtime, (date) => date.getTime()).pipe(Option.getOrElse(() => 0));

      const removeIfUnchanged = Effect.fnUntraced(function* (
        filePath: string,
        expectedMtimeMs: number,
        providerSessionId: string | undefined,
      ): Effect.fn.Return<boolean> {
        if (providerSessionId !== undefined && isSessionActive?.(providerSessionId)) {
          return false;
        }
        const latest = yield* fs.stat(filePath).pipe(Effect.option);
        if (
          Option.isNone(latest) ||
          latest.value.type !== "File" ||
          statMtimeMs(latest.value) !== expectedMtimeMs
        ) {
          return false;
        }
        const deleted = yield* fs.remove(filePath, { force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        return deleted;
      });

      const nowMs = yield* Clock.currentTimeMillis;
      const cutoffMs = nowMs - maxAgeMs;
      const evictable: Array<{
        readonly filePath: string;
        readonly mtimeMs: number;
        readonly providerSessionId: string | undefined;
      }> = [];
      let removed = 0;

      for (const name of entries.value) {
        if (!name.endsWith(".json")) continue;
        const filePath = path.join(dir, name);
        const stat = yield* fs.stat(filePath).pipe(Effect.option);
        if (Option.isNone(stat) || stat.value.type !== "File") continue;
        const mtimeMs = statMtimeMs(stat.value);

        // Keep the record on any transient/permission read failure; only remove proven malformed files.
        const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
        if (Option.isNone(raw)) continue;
        const record = decodePersistedHostConfigDir(raw.value);
        if (Option.isNone(record)) {
          if (yield* removeIfUnchanged(filePath, mtimeMs, undefined)) {
            removed += 1;
          }
          continue;
        }
        const sessionId = record.value.providerSessionId;
        if (sessionId !== undefined && isSessionActive?.(sessionId)) {
          continue;
        }
        const hostDirExists = yield* fs
          .exists(record.value.hostConfigDir)
          .pipe(Effect.orElseSucceed(() => true));
        if (!hostDirExists) {
          if (yield* removeIfUnchanged(filePath, mtimeMs, sessionId)) {
            removed += 1;
          }
          continue;
        }
        if (mtimeMs < cutoffMs) {
          if (yield* removeIfUnchanged(filePath, mtimeMs, sessionId)) {
            removed += 1;
          }
        } else {
          evictable.push({ filePath, mtimeMs, providerSessionId: sessionId });
        }
      }

      if (evictable.length > maxEntries) {
        evictable.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = evictable.length - maxEntries;
        for (let i = 0; i < excess; i += 1) {
          const item = evictable[i]!;
          if (yield* removeIfUnchanged(item.filePath, item.mtimeMs, item.providerSessionId)) {
            removed += 1;
          }
        }
      }
      return removed;
    }).pipe(
      Effect.provide(NodePath.layer),
      Effect.catchCause(() => Effect.succeed(0)),
    );
  },
);

export const persistLaunchHookHostConfigDir = Effect.fn("launchHook.persistHostConfigDir")(
  function* (input: {
    readonly stateDir: string;
    readonly provider: LaunchHookProvider;
    readonly providerSessionId: string;
    readonly hostConfigDir: string;
    readonly nativeSessionId?: string | undefined;
  }) {
    return yield* Effect.gen(function* () {
      const contents = `${encodePersistedHostConfigDir({
        provider: input.provider,
        hostConfigDir: input.hostConfigDir,
        providerSessionId: input.providerSessionId,
        ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
      })}\n`;
      const sessionPath = yield* hostConfigDirRecordPath(
        input.stateDir,
        `session:${input.providerSessionId}`,
      );
      yield* writeFileStringAtomically({ filePath: sessionPath, contents });
      if (input.nativeSessionId !== undefined && input.nativeSessionId.length > 0) {
        const nativePath = yield* hostConfigDirRecordPath(
          input.stateDir,
          `native:${input.provider}:${input.nativeSessionId}`,
        );
        yield* writeFileStringAtomically({ filePath: nativePath, contents });
      }
    }).pipe(Effect.provide(NodePath.layer));
  },
);

const touchRecordMtime = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, filePath: string) {
  const now = DateTime.toDateUtc(yield* DateTime.now);
  yield* fs.utimes(filePath, now, now).pipe(Effect.ignore);
});

export const readLaunchHookHostConfigDir = Effect.fn("launchHook.readHostConfigDir")(
  function* (input: {
    readonly stateDir: string;
    readonly provider: LaunchHookProvider;
    readonly providerSessionId: string;
  }) {
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* hostConfigDirRecordPath(
        input.stateDir,
        `session:${input.providerSessionId}`,
      );
      const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
      if (Option.isNone(raw)) return undefined;
      const hostConfigDir = decodePersistedHostConfigDir(raw.value).pipe(
        Option.filter((record) => record.provider === input.provider),
        Option.map((record) => record.hostConfigDir),
        Option.getOrUndefined,
      );
      if (hostConfigDir !== undefined) {
        yield* touchRecordMtime(fs, filePath);
      }
      return hostConfigDir;
    }).pipe(Effect.provide(NodePath.layer));
  },
);

export const readLaunchHookHostConfigDirByNativeId = Effect.fn(
  "launchHook.readHostConfigDirByNativeId",
)(function* (input: {
  readonly stateDir: string;
  readonly provider: LaunchHookProvider;
  readonly nativeSessionId: string;
}) {
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* hostConfigDirRecordPath(
      input.stateDir,
      `native:${input.provider}:${input.nativeSessionId}`,
    );
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) return undefined;
    const hostConfigDir = decodePersistedHostConfigDir(raw.value).pipe(
      Option.filter((record) => record.provider === input.provider),
      Option.map((record) => record.hostConfigDir),
      Option.getOrUndefined,
    );
    if (hostConfigDir !== undefined) {
      yield* touchRecordMtime(fs, filePath);
    }
    return hostConfigDir;
  }).pipe(Effect.provide(NodePath.layer));
});
