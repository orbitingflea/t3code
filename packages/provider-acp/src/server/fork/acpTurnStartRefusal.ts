import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { findModelConfigOption } from "../runtimeModel.ts";
import { flattenSelectChoices } from "../sessionConfig.ts";

/** The runtime was not ready for a turn, but the session is intact. */
export class AcpTurnStartRefusalError extends Schema.TaggedError<AcpTurnStartRefusalError>()(
  "AcpTurnStartRefusalError",
  {
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isAcpTurnStartRefusalError = Schema.is(AcpTurnStartRefusalError);

export class AcpModelCatalogUnavailableError extends Schema.TaggedError<AcpModelCatalogUnavailableError>()(
  "AcpModelCatalogUnavailableError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The agent started without an available model list, so it could not select "${this.model}". Check the provider connection and retry.`;
  }
}

export const isAcpModelCatalogUnavailableError = Schema.is(AcpModelCatalogUnavailableError);

function findIdOnlyModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  return configOptions?.find(
    (entry) => entry.type === "select" && entry.category == null && entry.id.trim() === "model",
  );
}

export function findAdvertisedModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models?: EffectAcpSchema.SessionModelState | null | undefined,
) {
  return (
    findModelConfigOption(configOptions) ??
    (models == null ? findIdOnlyModelConfigOption(configOptions) : undefined)
  );
}

export function hasAdvertisedModels(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  const option = findModelConfigOption(configOptions) ?? findIdOnlyModelConfigOption(configOptions);
  if (
    option?.type === "select" &&
    (flattenSelectChoices(option.options).length > 0 || option.currentValue.trim().length > 0)
  ) {
    return true;
  }
  return (
    (models?.availableModels.length ?? 0) > 0 || (models?.currentModelId?.trim().length ?? 0) > 0
  );
}

export const refuseTurnStartAfter = (
  abandonWakes: Effect.Effect<void>,
  restartRuntime: Effect.Effect<void> = Effect.void,
) =>
  Effect.catch((error: ProviderAdapter.ProviderAdapterProtocolError) =>
    (Predicate.isTagged(error.cause, "T3BashUnavailableError") ? restartRuntime : Effect.void).pipe(
      Effect.andThen(abandonWakes),
      Effect.andThen(
        Effect.fail(new AcpTurnStartRefusalError({ detail: error.detail, cause: error })),
      ),
    ),
  );
