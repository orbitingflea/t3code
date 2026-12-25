import * as Effect from "effect/Effect";

const AGENT_SLICE_MEMORY_MAX_ENV = "T3CODE_AGENT_SLICE_MEMORY_MAX";
const AGENT_SCOPE_MEMORY_MAX_ENV = "T3CODE_AGENT_SCOPE_MEMORY_MAX";

const BINARY_UNIT_BYTES = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
} as const;

type MemoryLimitSpec =
  | { readonly _tag: "infinity" }
  | { readonly _tag: "bytes"; readonly bytes: number }
  | { readonly _tag: "percent"; readonly percent: number };

function parseMemoryLimitSpec(raw: string): MemoryLimitSpec | undefined {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === "infinity") {
    return { _tag: "infinity" };
  }

  const percentMatch = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (percentMatch !== null) {
    const percent = Number(percentMatch[1]);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return undefined;
    return { _tag: "percent", percent };
  }

  const plainBytesMatch = /^(\d+)b?$/i.exec(trimmed);
  if (plainBytesMatch !== null) {
    const bytes = Number(plainBytesMatch[1]);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return undefined;
    return { _tag: "bytes", bytes };
  }

  const unitMatch = /^(\d+(?:\.\d+)?)(k|m|g|t)(?:ib|i)?$/i.exec(trimmed);
  if (unitMatch !== null) {
    const unit = unitMatch[2]!.toLowerCase() as keyof typeof BINARY_UNIT_BYTES;
    const bytes = Math.floor(Number(unitMatch[1]) * BINARY_UNIT_BYTES[unit]);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return undefined;
    return { _tag: "bytes", bytes };
  }

  return undefined;
}

function resolveMemoryLimitSpec(spec: MemoryLimitSpec, totalBytes: number): number | "infinity" {
  switch (spec._tag) {
    case "infinity":
      return "infinity";
    case "bytes":
      return spec.bytes;
    case "percent":
      return Math.max(1, Math.min(totalBytes, Math.floor(totalBytes * (spec.percent / 100))));
  }
}

const parseEnvOverride = Effect.fn("ForkAgentScopeMemoryLimits.parseEnvOverride")(function* (
  envName: string,
  raw: string | undefined,
) {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = parseMemoryLimitSpec(raw);
  if (parsed !== undefined) return parsed;
  yield* Effect.logWarning(
    "Ignoring invalid agent memory limit override; use bytes, K/M/G/T (base 1024), >0-100%, or infinity",
    { envName, value: raw },
  );
  return undefined;
});

/**
 * Reads optional `T3CODE_AGENT_SLICE_MEMORY_MAX` and `T3CODE_AGENT_SCOPE_MEMORY_MAX`
 * overrides from the server environment and resolves them to integer bytes or `infinity`.
 */
export const readAgentScopeMemoryPolicy = Effect.fn("ForkAgentScopeMemoryLimits.readPolicy")(
  function* (environment: NodeJS.ProcessEnv) {
    const sliceMemoryMax = yield* parseEnvOverride(
      AGENT_SLICE_MEMORY_MAX_ENV,
      environment[AGENT_SLICE_MEMORY_MAX_ENV],
    );
    const scopeMemoryMax = yield* parseEnvOverride(
      AGENT_SCOPE_MEMORY_MAX_ENV,
      environment[AGENT_SCOPE_MEMORY_MAX_ENV],
    );

    const resolveScopeMemoryMax = (totalBytes: number) =>
      scopeMemoryMax === undefined ? undefined : resolveMemoryLimitSpec(scopeMemoryMax, totalBytes);

    return {
      hasSliceOverride: sliceMemoryMax !== undefined,
      resolveSliceLimits: (
        defaults: { readonly high: number | string; readonly max: number },
        totalBytes: number,
      ): { readonly high: number | string; readonly max: number | "infinity" } => {
        if (sliceMemoryMax === undefined) return defaults;
        const max = resolveMemoryLimitSpec(sliceMemoryMax, totalBytes);
        return {
          high:
            typeof defaults.high !== "number" || max === "infinity"
              ? defaults.high
              : Math.min(defaults.high, max),
          max,
        };
      },
      scopeMemoryMax: resolveScopeMemoryMax,
      scopeProperties: (totalBytes: number): ReadonlyArray<string> => {
        const resolved = resolveScopeMemoryMax(totalBytes);
        return resolved === undefined ? [] : [`--property=MemoryMax=${resolved}`];
      },
    };
  },
);

export const createAgentSliceMemoryController = Effect.fn(
  "ForkAgentScopeMemoryLimits.createController",
)(function* ({
  environment,
  hasOtherLiveOwner,
  totalMemoryBytes,
  readHasSwap,
  readSliceActiveState,
  setSliceProperties,
  defaultSliceLimits,
}: {
  readonly environment: NodeJS.ProcessEnv;
  readonly hasOtherLiveOwner: boolean;
  readonly totalMemoryBytes: () => number;
  readonly readHasSwap: Effect.Effect<boolean>;
  readonly readSliceActiveState: Effect.Effect<string | undefined>;
  readonly setSliceProperties: (properties: ReadonlyArray<string>) => Effect.Effect<boolean>;
  readonly defaultSliceLimits: (
    totalBytes: number,
    hasSwap: boolean,
  ) => { readonly high: number | string; readonly max: number };
}) {
  const policy = yield* readAgentScopeMemoryPolicy(environment);
  const preserveSharedSlice =
    !policy.hasSliceOverride && (hasOtherLiveOwner || (yield* readSliceActiveState) === "active");
  let preApplied: { readonly total: number; readonly hasSwap: boolean } | undefined;

  const sliceLimits = (total: number, hasSwap: boolean) =>
    policy.resolveSliceLimits(defaultSliceLimits(total, hasSwap), total);

  return {
    preserveSharedSlice,
    sliceLimits,
    scopeMemoryMax: policy.scopeMemoryMax,
    scopeProperties: policy.scopeProperties,
    alreadyApplied: (total: number, hasSwap: boolean) =>
      preApplied !== undefined && preApplied.total === total && preApplied.hasSwap === hasSwap,
    applyBeforeProbe: Effect.gen(function* () {
      if (preserveSharedSlice) return false;
      const total = totalMemoryBytes();
      const hasSwap = yield* readHasSwap;
      const limits = sliceLimits(total, hasSwap);
      const applied = yield* setSliceProperties([
        `MemoryHigh=${limits.high}`,
        `MemoryMax=${limits.max}`,
      ]);
      if (applied) preApplied = { total, hasSwap };
      return applied;
    }),
  };
});
