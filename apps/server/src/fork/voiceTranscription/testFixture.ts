import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";

const antigravity = ProviderDriverKind.make("antigravity");
export const antigravityInstanceId = ProviderInstanceId.make("antigravity");

export interface VoiceTestInstance {
  readonly instanceId?: ProviderInstanceId;
  readonly models?: ServerProvider["models"];
  readonly transcribeVoice: NonNullable<ProviderInstance["transcribeVoice"]>;
}

/** Ready Antigravity accounts, as the registries and settings of a running server report them. */
export function voiceProvidersLayer(
  accounts: ReadonlyArray<VoiceTestInstance>,
  settings: DeepPartial<ServerSettings> = {},
) {
  const instances = accounts.map(
    ({ instanceId = antigravityInstanceId, transcribeVoice }) =>
      ({ instanceId, driverKind: antigravity, enabled: true, transcribeVoice }) as ProviderInstance,
  );
  const snapshots = accounts.map(
    ({ instanceId = antigravityInstanceId, models = [] }): ServerProvider => ({
      instanceId,
      driver: antigravity,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      supportsVoiceTranscription: true,
      checkedAt: "2026-12-22T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
    }),
  );
  return Layer.mergeAll(
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<void>();
        return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          getInstance: Effect.fn("VoiceTestRegistry.getInstance")((id: ProviderInstanceId) =>
            Effect.succeed(instances.find((instance) => instance.instanceId === id)),
          ),
          listInstances: Effect.succeed(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed(snapshots),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ServerSettingsModule.layerTest({
      providerInstances: Object.fromEntries(
        instances.map(({ instanceId }) => [instanceId, { driver: antigravity, enabled: true }]),
      ),
      ...settings,
    }),
  );
}
