import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { resolveVoiceTranscriptionPickerState } from "./voiceTranscription.ts";

type VoiceDuplexSwitches = Pick<
  ServerSettings,
  "voiceDuplexMeetings" | "voiceDuplexCalls" | "voiceDuplexLiveVoice"
>;

/** Whether two agents answer a voice message that came from this surface. */
export function voiceDuplexEnabled(
  settings: VoiceDuplexSwitches,
  voice: Pick<LiveVoiceContextPayload, "surface" | "replyMode">,
): boolean {
  if (voice.surface === "meeting") return settings.voiceDuplexMeetings;
  return voice.replyMode === "spoken" ? settings.voiceDuplexCalls : settings.voiceDuplexLiveVoice;
}

type VoiceDuplexFastModelSettings = Pick<
  ServerSettings,
  "voiceDuplexFastModelSelection" | "providerInstances" | "projectSettingsOverrides"
>;

/** The fast agent hears the recording itself, so it chooses from the models that transcribe. */
export const voiceDuplexFastModelPickerSettings = <Settings extends VoiceDuplexFastModelSettings>(
  settings: Settings,
) => ({ ...settings, voiceTranscriptionModelSelection: settings.voiceDuplexFastModelSelection });

/** Null when the chosen model cannot run. It is never replaced with another one. */
export function resolveVoiceDuplexFastModel(
  settings: VoiceDuplexFastModelSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId?: ProjectId | null,
): ModelSelection | null {
  const { selection, savedAvailable } = resolveVoiceTranscriptionPickerState(
    voiceDuplexFastModelPickerSettings(settings),
    providers,
    projectId,
  );
  return savedAvailable ? selection : null;
}
