import { isVoiceFastThreadId } from "@t3tools/contracts/fork/voiceDuplex";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";

/** The fast voice agent only talks. It runs in an empty folder and nothing it asks for is granted. */
export const layer = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const cwd = path.join(stateDir, "voice-fast");
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveVoiceFast")(function* (input) {
        if (!isVoiceFastThreadId(input.thread.id)) return yield* base.resolve(input);
        const { maxRuntimeMode } = yield* base.resolve({ ...input, includeWorkspace: false });
        yield* fileSystem.makeDirectory(cwd, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new RuntimePolicy.RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        });
      }),
    });
  }),
);
