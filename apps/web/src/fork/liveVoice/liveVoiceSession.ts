import {
  LiveVoiceSessionController,
  type LiveVoiceSessionSnapshot,
  type LiveVoiceTarget as SharedLiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { startComposerTurn } from "../../state/threads";
import { createDefaultLiveVoiceSessionDeps } from "./liveVoiceDelivery";

export interface LiveVoiceSendOptions {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly titleSeed?: string | undefined;
  readonly bootstrap?: Parameters<typeof startComposerTurn.run>[1]["input"]["bootstrap"];
  readonly onDispatched?: () => void;
}

export interface LiveVoiceTarget extends SharedLiveVoiceTarget {
  readonly draftTarget: ComposerThreadTarget;
  readonly isLocalDraft?: boolean | undefined;
  readonly open: () => void;
  readonly readSendOptions: () => LiveVoiceSendOptions | null;
}

export type WebLiveVoiceSnapshot = LiveVoiceSessionSnapshot<LiveVoiceTarget>;
export type WebLiveVoiceSession = LiveVoiceSessionController<LiveVoiceTarget>;

export const liveVoiceSession: WebLiveVoiceSession = new LiveVoiceSessionController(
  createDefaultLiveVoiceSessionDeps(),
);
