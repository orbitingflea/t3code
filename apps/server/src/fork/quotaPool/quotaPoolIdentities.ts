import {
  type UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshot as UsageLimitSourceSnapshotSchema,
} from "@t3tools/contracts/providerUsageLimits";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";

const { id, endpoint, poolId } = UsageLimitSourceSnapshotSchema.fields;
const PoolIdentities = Schema.fromJsonString(Schema.Array(Schema.Struct({ id, endpoint, poolId })));
const decodeIdentities = Schema.decodeUnknownEffect(PoolIdentities);
const encodeIdentities = Schema.encodeEffect(PoolIdentities);

/** Names the pool behind a failing source, as last read at the same endpoint, across restarts. */
export const makePoolIdentities = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "quota-pools.json");
  let saved = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => "[]"));
  let known = yield* decodeIdentities(saved).pipe(Effect.orElseSucceed(() => []));

  return Effect.fn("quotaPool.identify")(function* (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    preservedIds?: ReadonlySet<string>,
  ) {
    const identified = sources.map((source) => {
      if (source.kind !== "pool" || source.error === undefined) return source;
      const last = known.find(
        (entry) => entry.id === source.id && entry.endpoint === source.endpoint,
      );
      return last ? { ...source, poolId: last.poolId } : source;
    });
    const identifiedIds = new Set(identified.map((source) => source.id));
    known = [
      ...identified.filter((source) => source.poolId !== undefined),
      ...(preservedIds
        ? known.filter((entry) => preservedIds.has(entry.id) && !identifiedIds.has(entry.id))
        : []),
    ];
    yield* encodeIdentities(known).pipe(
      Effect.flatMap((contents) =>
        contents === saved
          ? Effect.void
          : writeFileStringAtomically({ filePath, contents }).pipe(
              Effect.andThen(Effect.sync(() => (saved = contents))),
            ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not save quota pool identities.", { cause }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return identified;
  });
});
