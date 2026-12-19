import { type ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const DRIVER_TO_AGENT: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "agy",
};

const encodePublicAgentSessionRecord = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      sessionId: Schema.String,
      threadId: ThreadId,
      scheduledFresh: Schema.Boolean,
    }),
  ),
);

export const makePublishAgentSession = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  return Effect.fn("AgentSessionRegistry.publishAgentSession")(function* (input: {
    readonly baseDir: string;
    readonly driver: ProviderDriverKind;
    readonly sessionId: string;
    readonly threadId: ThreadId;
    readonly scheduledFresh: boolean;
  }) {
    const agent = DRIVER_TO_AGENT[input.driver];
    if (agent === undefined) {
      return;
    }
    const hash = Hex.encode(
      yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(input.sessionId))
        .pipe(Effect.orDie),
    );
    const filePath = path.join(input.baseDir, "public", "sessions", `${agent}-${hash}.json`);
    yield* encodePublicAgentSessionRecord({
      v: 1,
      sessionId: input.sessionId,
      threadId: input.threadId,
      scheduledFresh: input.scheduledFresh,
    }).pipe(
      Effect.flatMap((encoded) =>
        writeFileStringAtomically({
          filePath,
          contents: `${encoded}\n`,
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.tapError((error) =>
        Effect.logWarning("Failed to publish public agent session file", {
          filePath,
          driver: input.driver,
          error: String(error),
        }),
      ),
      Effect.ignore,
    );
  });
});
