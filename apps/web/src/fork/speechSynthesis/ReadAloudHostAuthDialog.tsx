import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type CloudSpeechSynthesisProvider, READ_ALOUD_LABELS } from "@t3tools/contracts/readAloud";
import {
  cloudSpeechSynthesisApiKeyProvider,
  cloudSpeechSynthesisCompanyName,
  cloudSpeechSynthesisHostAuthDescription,
  cloudSpeechSynthesisHostAuthSummary,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import { T, useGT, Var } from "gt-react";
import * as Option from "effect/Option";
import { useState } from "react";
import { ReadAloudKeyDialog } from "../../components/settings/ReadAloudKeyDialog";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { useSpeechProviderReadiness } from "./speechProviderReadiness";

export function ReadAloudHostAuthDialog({
  environment,
  provider,
  supportsSettingsKey,
  onEnable,
  close,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">;
  provider: CloudSpeechSynthesisProvider;
  supportsSettingsKey: boolean;
  onEnable: () => void;
  close: () => void;
}) {
  const id = environment.environmentId;
  const name = READ_ALOUD_LABELS[provider];
  const company = cloudSpeechSynthesisCompanyName(provider);
  const apiKeyProvider = cloudSpeechSynthesisApiKeyProvider(provider);
  const gt = useGT();
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const connected = canUse && prepared !== null;
  const [enterKey, setEnterKey] = useState(false);
  const { readiness, retry } = useSpeechProviderReadiness({
    prepared,
    canUse,
    provider: enterKey ? null : provider,
    environmentLabel: environment.label,
    supportsSettingsKey,
    onResolved: (_provider, result) => {
      if (
        supportsSettingsKey &&
        apiKeyProvider !== null &&
        result.status === "unavailable" &&
        !result.policyBlocked
      ) {
        setEnterKey(true);
      }
    },
  });

  if (enterKey && apiKeyProvider !== null) {
    return (
      <ReadAloudKeyDialog
        environment={environment}
        provider={provider}
        apiKeyProvider={apiKeyProvider}
        hostAuthAvailable={false}
        active={false}
        onEnable={onEnable}
        close={close}
      />
    );
  }

  const canEnable = connected && readiness?.status === "ready";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Read replies aloud with ${{ name }}?`}</DialogTitle>
          <DialogDescription>
            {cloudSpeechSynthesisHostAuthDescription(company, environment.label)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!connected ? (
            <p>
              <T>
                Connect to <Var>{environment.label}</Var> to continue.
              </T>
            </p>
          ) : readiness?.status === "checking" || readiness === null ? (
            <p role="status">Checking credentials…</p>
          ) : readiness.status === "error" || readiness.status === "unavailable" ? (
            <div className="flex flex-col items-start gap-2">
              <p role="alert" className="text-sm text-destructive">
                {readiness.message}
              </p>
              <Button type="button" size="sm" variant="outline" onClick={retry}>
                Retry
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {cloudSpeechSynthesisHostAuthSummary(company, environment.label, supportsSettingsKey)}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {canEnable && (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onEnable();
                close();
              }}
            >
              <T>
                Use <Var>{name}</Var>
              </T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
