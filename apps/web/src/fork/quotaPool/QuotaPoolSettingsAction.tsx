import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { parseUrl } from "@t3tools/shared/url";
import { PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { sourceIdFromUrl } from "../../components/settings/AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "../../components/settings/SecretSourceInput";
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
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";

export function quotaPoolKindLabel(kind: string): string | null {
  return kind === "pool" ? "Quota pool" : null;
}

export function QuotaPoolSettingsAction({
  environmentId,
  environmentLabel,
  sources,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon className="size-3" aria-hidden />
        Add quota pool
      </Button>
      {open ? (
        <AddQuotaPoolDialog
          open
          onOpenChange={setOpen}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function AddQuotaPoolDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const [url, setUrl] = useState("");
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const [label, setLabel] = useState("");

  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const trimmedUrl = url.trim();
  const parsed = parseUrl(trimmedUrl);
  const canSave =
    keyValid &&
    parsed !== null &&
    /^https?:$/.test(parsed.protocol) &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash &&
    managementKey !== "";

  const reset = () => {
    setUrl("");
    setKeyDraft("");
    setKeyValid(true);
    setLabel("");
  };

  const save = () => {
    if (!canSave) return;
    const id = sourceIdFromUrl(trimmedUrl, sources, "pool");
    updateSettings({
      usageLimitSources: {
        [id]: {
          kind: "pool",
          ...(label.trim() ? { label: label.trim() } : {}),
          url: trimmedUrl,
          managementKey,
          enabled: true,
        },
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add a quota pool</DialogTitle>
          <DialogDescription>
            Read pooled account quotas, history, and reset credits on {environmentLabel}. The key
            stays on that server.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="quota-pool-url">Pool URL</Label>
              <Input
                id="quota-pool-url"
                placeholder="http://127.0.0.1:8731"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="quota-pool-key">Bearer key</Label>
              <SecretSourceInput
                id="quota-pool-key"
                aria-label="Bearer key"
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="quota-pool-label">Label (optional)</Label>
              <Input
                id="quota-pool-label"
                dir="auto"
                placeholder="Defaults to the pool host name"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            Add pool
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
