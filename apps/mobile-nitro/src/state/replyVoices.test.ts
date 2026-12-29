import { describe, expect, it } from "@effect/vitest";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { resolveReplyVoiceCatalog } from "./replyVoices.ts";

const emptyCatalog = (error: string): SpeechSynthesisCatalog => ({
  ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
  defaultModel: "gpt-4o-mini-tts",
  apiKeyProvider: "openai",
  error,
});

const readyCatalog = (voice: string): SpeechSynthesisCatalog => ({
  ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
  defaultModel: "gpt-4o-mini-tts",
  apiKeyProvider: "openai",
  supportsVoiceSelection: true,
  models: [{ id: "gpt-4o-mini-tts", name: "GPT-4o mini TTS", voices: [voice] }],
});

describe("resolveReplyVoiceCatalog", () => {
  it.effect("returns null when there are no connected environments", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const result = yield* resolveReplyVoiceCatalog([] as ReadonlyArray<string>, (env) =>
        Effect.sync(() => {
          requested.push(env);
          return emptyCatalog("unused");
        }),
      );
      expect(result).toBeNull();
      expect(requested).toEqual([]);
    }),
  );

  it.effect("requests a single environment catalog once when it returns no voices", () =>
    Effect.gen(function* () {
      const catalog = emptyCatalog("OpenAI API key is not configured.");
      const requested: Array<string> = [];
      const result = yield* resolveReplyVoiceCatalog(["env-a"], (env) =>
        Effect.sync(() => {
          requested.push(env);
          return catalog;
        }),
      );
      expect(result).toEqual(catalog);
      expect(requested).toEqual(["env-a"]);
    }),
  );

  it.effect("requests a single environment catalog once when the lookup fails", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const exit = yield* Effect.exit(
        resolveReplyVoiceCatalog(["env-a"], (env) =>
          Effect.suspend(() => {
            requested.push(env);
            return Effect.fail("network error");
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(requested).toEqual(["env-a"]);
    }),
  );

  it.effect(
    "tries each environment at most once and falls back to the first voiceless catalog",
    () =>
      Effect.gen(function* () {
        const missingKeyA = emptyCatalog("Missing key on A");
        const requested: Array<string> = [];
        const result = yield* resolveReplyVoiceCatalog(["env-a", "env-b"], (env) =>
          Effect.suspend(() => {
            requested.push(env);
            return env === "env-a" ? Effect.succeed(missingKeyA) : Effect.fail("B unavailable");
          }),
        );
        expect(result).toEqual(missingKeyA);
        expect(requested).toEqual(["env-a", "env-b"]);
      }),
  );

  it.effect(
    "picks the first environment that offers voices without re-requesting earlier ones",
    () =>
      Effect.gen(function* () {
        const readyB = readyCatalog("alloy");
        const requested: Array<string> = [];
        const result = yield* resolveReplyVoiceCatalog(["env-a", "env-b", "env-c"], (env) =>
          Effect.suspend(() => {
            requested.push(env);
            return env === "env-b"
              ? Effect.succeed(readyB)
              : Effect.succeed(emptyCatalog(`Missing key on ${env}`));
          }),
        );
        expect(result).toEqual(readyB);
        expect(requested).toEqual(["env-a", "env-b"]);
      }),
  );
});
