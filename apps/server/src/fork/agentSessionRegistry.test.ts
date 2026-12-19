import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { publishAgentSession } from "./agentSessionRegistry.ts";

const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("agentSessionRegistry", (it) => {
  it.effect("publishes Claude, Codex, and Antigravity sessions under baseDir/public/sessions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-" });
      const threadId = ThreadId.make("thread-1");

      for (const [driverName, agent] of [
        ["claudeAgent", "claude"],
        ["codex", "codex"],
        ["antigravity", "agy"],
      ] as const) {
        const driver = ProviderDriverKind.make(driverName);
        const sessionId = `${agent}-native-123`;
        yield* publishAgentSession({
          baseDir,
          driver,
          sessionId,
          threadId,
          scheduledFresh: driverName === "codex",
        });
        const hash = Hex.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
        );
        const expected = path.join(baseDir, "public", "sessions", `${agent}-${hash}.json`);
        const parsed = yield* decodeUnknownJson(yield* fs.readFileString(expected));
        assert.deepStrictEqual(parsed, {
          v: 1,
          sessionId,
          threadId,
          scheduledFresh: driverName === "codex",
        });
      }

      yield* publishAgentSession({
        baseDir,
        driver: ProviderDriverKind.make("pi"),
        sessionId: "sid-1",
        threadId,
        scheduledFresh: false,
      });
      yield* publishAgentSession({
        baseDir,
        driver: ProviderDriverKind.make("codex"),
        sessionId: " ",
        threadId,
        scheduledFresh: false,
      });
      const files = yield* fs.readDirectory(path.join(baseDir, "public", "sessions"));
      assert.strictEqual(files.length, 3);
    }),
  );
});
