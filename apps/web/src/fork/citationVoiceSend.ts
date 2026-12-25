import { toastManager } from "../components/ui/toast";
import { backgroundVoiceInput, hasActiveVoiceInputMatching } from "../speech/voiceInputSession";
import { CITATION_RECORDING_SEND_COPY } from "./forkCopy";

/** Stops a recording for a citation in this draft. Returns true while the send must wait for it. */
export function finishCitationVoice(draftKey: string): boolean {
  const ownerPrefix = `${JSON.stringify(["citation", draftKey]).slice(0, -1)},`;
  const inDraft = (ownerKey: string) => ownerKey.startsWith(ownerPrefix);
  if (!hasActiveVoiceInputMatching(inDraft)) return false;
  const recording = backgroundVoiceInput();
  if (recording?.ownerKey && inDraft(recording.ownerKey)) void recording.stop();
  toastManager.add({ type: "info", ...CITATION_RECORDING_SEND_COPY });
  return true;
}
