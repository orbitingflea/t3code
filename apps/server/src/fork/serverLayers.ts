import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as AnytaskBoard from "./anytask/AnytaskBoard.ts";
import * as BuiltinProxyHttp from "./builtinProxy/http.ts";
import * as HostFilesHttp from "./hostFiles/http.ts";
import * as HostMonitor from "./hostMonitor/HostMonitorService.ts";
import * as OpenInClientAppHttp from "./openInClientApp/http.ts";
import * as QuotaForecast from "./quotaPool/QuotaForecastService.ts";
import * as SecretDeliveryService from "./secretDelivery/SecretDeliveryService.ts";
import * as SessionViewHttp from "./sessionViews/sessionViewHttp.ts";
import * as SpokenCallService from "./spokenCall/SpokenCallService.ts";
import * as SshIdentitiesHttp from "./sshIdentities/http.ts";
import * as TopLevelThreadPruneHttp from "./topLevelThreadPrune/topLevelThreadPruneHttp.ts";
import * as TreeChatService from "./treeChat/TreeChatService.ts";
import * as ChatVoiceTranscriptionService from "./voiceTranscription/ChatVoiceTranscriptionService.ts";
import * as VoiceDuplexService from "./voiceDuplex/VoiceDuplexService.ts";
import * as VoiceTurnEndpointHttp from "./voiceTurnEndpoint/http.ts";

export const layerServices = Layer.mergeAll(
  AnytaskBoard.layer,
  HostMonitor.layer,
  QuotaForecast.layer,
);

export const layerRoutes = Layer.mergeAll(
  BuiltinProxyHttp.layer,
  HostFilesHttp.layer,
  OpenInClientAppHttp.layer,
  SessionViewHttp.layer.pipe(
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
  ),
  SshIdentitiesHttp.layer,
  TopLevelThreadPruneHttp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        RuntimeLayer.layerEventSink,
        EffectOutbox.layer,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
  ),
  VoiceTurnEndpointHttp.layer,
);

/** Services that only the routes use, so they are built on top of the orchestration layers. */
export const layerRouteServices = Layer.mergeAll(
  VoiceDuplexService.layer.pipe(
    Layer.provideMerge(SpokenCallService.layer),
    Layer.provide(
      Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
    ),
  ),
  ChatVoiceTranscriptionService.layer.pipe(Layer.provideMerge(TreeChatService.layer)),
  SecretDeliveryService.layer,
);
