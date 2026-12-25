import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveServerModelDictationStatus } from "@t3tools/shared/fork/voiceTranscription";
import { MicIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ComposerSpeechControls } from "~/components/chat/ComposerSpeechButton";
import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { SERVER_MODEL_DICTATION_COPY } from "~/fork/forkCopy";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";

export function ServerModelDictationSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly project: {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
  } | null;
}) {
  const sameEnvironmentProject =
    props.project?.environmentId === props.environmentId ? props.project : null;
  const projectId = sameEnvironmentProject?.id ?? null;
  const projectName = sameEnvironmentProject?.title ?? null;
  const { environments } = useEnvironments();
  const config =
    environments.find((entry) => entry.environmentId === props.environmentId)?.serverConfig ?? null;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const status = config
    ? resolveServerModelDictationStatus(config.settings, providers, projectId)
    : null;
  const [transcript, setTranscript] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState(false);
  const speech = useEnvironmentSpeechInput({
    environmentId: props.environmentId,
    projectId,
    projectName,
    ownerKey: JSON.stringify(["server-model-test", props.environmentId, projectId]),
    cleanup: false,
    readsActivity: false,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => setTranscript(text),
  });
  const description =
    status === null
      ? SERVER_MODEL_DICTATION_COPY.description
      : status.available
        ? `${status.modelLabel}. ${SERVER_MODEL_DICTATION_COPY.description}`
        : status.reason;

  return (
    <SettingsRow
      title={SERVER_MODEL_DICTATION_COPY.label}
      description={description}
      control={
        <div className="flex items-center gap-1.5">
          {speech.state.phase !== "idle" ? (
            <ComposerSpeechControls
              state={speech.state}
              onStart={() => void speech.start()}
              onStop={() => void speech.stop()}
              onCancel={() => speech.cancel()}
              onSkipPostProcessing={() => speech.skipPostProcessing()}
            />
          ) : speech.available ? (
            <Button
              size="sm"
              variant="outline"
              disabled={status !== null && !status.available}
              onClick={() => {
                setShowTranscript(true);
                void speech.start();
              }}
            >
              <MicIcon />
              {SERVER_MODEL_DICTATION_COPY.testButton}
            </Button>
          ) : null}
        </div>
      }
    >
      {showTranscript ? (
        <div className="mt-3 flex items-start gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 ps-3 pe-1">
          <p
            role="status"
            aria-label="Test transcript"
            className="min-w-0 flex-1 py-1.5 select-text whitespace-pre-wrap break-words text-sm"
          >
            {transcript === null
              ? SERVER_MODEL_DICTATION_COPY.testHint
              : transcript || "No speech recognized. Try again."}
          </p>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label="Close model test"
            onClick={() => {
              speech.cancel();
              setShowTranscript(false);
            }}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
