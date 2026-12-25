import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeCodexAccountWatch } from "./codexAccount.ts";

const authJson = (accountId: string, userId: string, accessToken: string) => {
  const claims = { "https://api.openai.com/auth": { user_id: userId } };
  return JSON.stringify({
    tokens: {
      account_id: accountId,
      id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`,
      access_token: accessToken,
    },
  });
};

it.effect("reports a different account in auth.json, not a refresh or an unreadable file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-account-" });
    const authPath = `${homePath}/auth.json`;
    yield* fs.writeFileString(authPath, authJson("acct-a", "user-a", "access-1"));
    const accountChanged = yield* (yield* makeCodexAccountWatch(fs))({ homePath }, {});

    assert.isFalse(yield* accountChanged, "unchanged");
    for (const [name, contents, expected] of [
      ["token refresh", authJson("acct-a", "user-a", "access-2"), false],
      ["malformed", "{", false],
      ["API-key login", JSON.stringify({ OPENAI_API_KEY: "test-key" }), false],
      ["another seat of the same workspace", authJson("acct-a", "user-b", "access-3"), true],
      ["another account", authJson("acct-b", "user-b", "access-4"), true],
    ] as const) {
      yield* fs.writeFileString(authPath, contents);
      assert.equal(yield* accountChanged, expected, name);
    }
    yield* fs.remove(authPath);
    assert.isFalse(yield* accountChanged, "missing");
  }).pipe(Effect.provide(NodeServices.layer)),
);
