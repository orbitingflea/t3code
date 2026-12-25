import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  type AntigravityChildWorkReadError,
  readAntigravityChildWork,
} from "../../provider/acp/AntigravityChildWork.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { resolveAntigravityUserHome } from "../../provider/Drivers/AntigravitySkills.ts";
import { readAntigravitySessionState } from "./antigravityCliRuntime.ts";
import type { AntigravityStateLocation } from "./antigravityStateContainer.ts";

type ChildWorkReadInput = Parameters<typeof readAntigravityChildWork>[0];

export const readAntigravityChildWorkForSession = Effect.fn("readAntigravityChildWorkForSession")(
  function* (input: {
    readonly stateDir: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: ChildWorkReadInput["launch"];
    readonly siblings: ChildWorkReadInput["siblings"];
  }) {
    const recorded = yield* readAntigravitySessionState({
      stateDir: input.stateDir,
      sessionId: input.rootSessionId,
    });
    if (recorded._tag === "found") {
      return yield* readAntigravityChildWork({
        profileDirectory: recorded.state,
        rootSessionId: input.rootSessionId,
        nativeTaskId: input.nativeTaskId,
        launch: input.launch,
        siblings: input.siblings,
      });
    }
    const path = yield* Path.Path;
    const directories = yield* resolveAntigravityInstanceDirectories(
      input.stateDir,
      input.providerInstanceId,
    );
    const defaultUserHome = resolveAntigravityUserHome(
      yield* HostProcess.Platform,
      yield* HostProcess.Environment,
      yield* HostProcess.HomeDirectory,
    );
    const candidates: ReadonlyArray<AntigravityStateLocation> = [
      { root: directories.profile, appFolder: "antigravity-acp" },
      { root: path.join(defaultUserHome, ".gemini"), appFolder: "antigravity-cli" },
    ];
    let firstError: AntigravityChildWorkReadError | undefined;
    for (const state of candidates) {
      const result = yield* readAntigravityChildWork({
        profileDirectory: state,
        rootSessionId: input.rootSessionId,
        nativeTaskId: input.nativeTaskId,
        launch: input.launch,
        siblings: input.siblings,
      }).pipe(
        Effect.map((children) => ({ _tag: "ok" as const, children })),
        Effect.catchTags({
          AntigravityChildWorkReadError: (error) =>
            Effect.succeed({ _tag: "error" as const, error }),
        }),
      );
      if (result._tag === "ok") {
        if (result.children.length > 0) {
          return result.children;
        }
      } else {
        firstError ??= result.error;
      }
    }
    if (firstError !== undefined) {
      return yield* firstError;
    }
    return [];
  },
);
