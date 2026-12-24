import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type CloudSpeechSynthesisProvider, READ_ALOUD_LABELS } from "@t3tools/contracts/readAloud";
import {
  cloudSpeechSynthesisCompanyName,
  cloudSpeechSynthesisHostAuthDescription,
  cloudSpeechSynthesisHostAuthSummary,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import { T, useGT, Var } from "gt-react";
import * as Option from "effect/Option";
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
  const gt = useGT();
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const connected = canUse && prepared !== null;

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
          {connected && (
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
