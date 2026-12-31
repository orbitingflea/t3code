import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { profileAntigravityRuntimeState } from "./antigravityCliRuntime.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;

const errorStepPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x12, error.length]),
    Buffer.from(error),
    Buffer.from("2'00000000-0000-4000-8000-000000000001-28"),
  ]);

const RAW_413_ERROR = errorStepPayload(
  'request failed (code 413): {"error":"payload_too_large","message":"request body exceeds 33554432 bytes"}',
);
const WRAPPED_413_ERROR = Buffer.concat([
  Buffer.from([0x0a, 0x24]),
  Buffer.from(
    'Agent execution terminated due to error.\u0012agent executor error: generating and executing: request failed (code 413): {"error":"payload_too_large","message":"request body exceeds 33554432 bytes"}\n(1) attached stack trace',
  ),
]);
const API_413_ERROR = Buffer.concat([
  Buffer.from([0x0a, 0x24]),
  Buffer.from(
    "Agent execution terminated due to error.\u0012agent executor error: Error 413, Message: Request Entity Too Large, Status: 413 Request Entity Too Large, Details: []",
  ),
]);
const STATUS_413_ERROR = Buffer.from("\u0012D413 (code 413): Payload Too Large\u001a");
const QUOTED_413_ERROR = errorStepPayload(
  'INVALID_ARGUMENT (code 400): bad payload mentioning request failed (code 413): {"error":"payload_too_large"}',
);
const NON_413_REQUEST_FAILED_ERROR = errorStepPayload(
  'request failed (code 500): {"error":"internal_error"}',
);

const EXPECTED_BROKEN_OUTCOME = {
  failure: {
    class: "provider_error",
    message:
      "Antigravity's saved conversation grew larger than the server allows. The next message starts a fresh Antigravity session with this thread's context.",
    code: "PAYLOAD_TOO_LARGE",
    retryable: true,
  },
  threadDisposition: "broken",
} as const;

describe("antigravityPayloadTooLargeOutcome", () => {
  it.effect("marks HTTP 413 payload rejections as broken so the next turn starts fresh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(
            profileAntigravityRuntimeState(profileDirectory),
            sessionId,
          );
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
            for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
          } finally {
            database.close();
          }
          const outcome = yield* check({ stopReason: "end_turn" }, options);
          return outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;
        });

      for (const options of [undefined, { retired: true }]) {
        assert.deepEqual(
          yield* turn(
            [
              [USER_INPUT, Buffer.from("Run the fixture.")],
              [ERROR_MESSAGE, RAW_413_ERROR],
            ],
            options,
          ),
          EXPECTED_BROKEN_OUTCOME,
        );
      }

      for (const error of [WRAPPED_413_ERROR, API_413_ERROR, STATUS_413_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, Buffer.from("Run the fixture.")],
            [ERROR_MESSAGE, error],
          ]),
          EXPECTED_BROKEN_OUTCOME,
        );
      }

      const quoted = yield* turn([
        [USER_INPUT, Buffer.from("Run the fixture.")],
        [ERROR_MESSAGE, QUOTED_413_ERROR],
      ]);
      assert.equal(quoted?.threadDisposition, "reusable");
      assert.deepInclude(quoted?.failure, {
        code: "INVALID_ARGUMENT",
        retryable: false,
      });

      const non413 = yield* turn([
        [USER_INPUT, Buffer.from("Run the fixture.")],
        [ERROR_MESSAGE, NON_413_REQUEST_FAILED_ERROR],
      ]);
      assert.equal(non413?.threadDisposition, "reusable");
      assert.equal(non413?.failure.code, null);

      assert.isUndefined(
        yield* turn([
          [USER_INPUT, Buffer.from("Run the fixture.")],
          [PLANNER_RESPONSE, RAW_413_ERROR],
        ]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
