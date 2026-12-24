import type { EditorId } from "@t3tools/contracts/editor";
import { ChevronRightIcon } from "lucide-react";
import { useId } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

import type { SshIdentityEntry } from "./sshIdentityClient";
import { SshKeyFormFields } from "./SshKeyFormFields";
import {
  editorDownloadUrl,
  formatDesktopEditorDisplayName,
  useSshOnboardingCopy,
  type SshOnboardingCopy,
} from "./sshOnboardingCopy";
import {
  isKeyFormSubmitDisabled,
  type SshOnboardingDialogEvent,
  type SshOnboardingDialogState,
} from "./sshOnboardingMachine";

function formatIdentityRow(
  entry: SshIdentityEntry,
  copy: SshOnboardingCopy,
): { readonly name: string; readonly detail: string } {
  if (entry.kind === "github") {
    return {
      name: `GitHub @${entry.username}`,
      detail: copy.githubKeyCountDetail(entry.keys.length),
    };
  }
  return {
    name: entry.label ?? entry.key.comment ?? copy.unnamedPublicKey,
    detail: `${entry.key.keyType} · ${entry.key.fingerprint}`,
  };
}

export function SshOnboardingDialog({
  state,
  dispatch,
  entries,
  ownerEmail,
  webVscodeAvailable,
  onPickDesktop,
  onPickWeb,
  onConfirmDevice,
  onAddKeyForDevice,
  onSubmitForm,
  onConfirmRemove,
  onRetryLoad,
}: {
  readonly state: SshOnboardingDialogState;
  readonly dispatch: (event: SshOnboardingDialogEvent) => void;
  readonly entries: ReadonlyArray<SshIdentityEntry>;
  readonly ownerEmail: string | null;
  readonly webVscodeAvailable: boolean;
  readonly onPickDesktop?: (editorId: EditorId) => void;
  readonly onPickWeb?: () => void;
  readonly onConfirmDevice?: (editorId: EditorId) => void;
  readonly onAddKeyForDevice?: (editorId: EditorId) => void;
  readonly onSubmitForm: (mode: "add-key" | "manage") => void;
  readonly onConfirmRemove: (id: string) => void;
  readonly onRetryLoad: () => void;
}) {
  const copy = useSshOnboardingCopy();
  const idPrefix = useId();
  const open = state.kind !== "closed";

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      dispatch({ type: "close" });
    }
  };

  const renderContent = () => {
    switch (state.kind) {
      case "closed":
        return null;

      case "choose": {
        const editorName = formatDesktopEditorDisplayName(state.editorId);
        const downloadUrl = editorDownloadUrl(state.editorId);
        return (
          <>
            <DialogHeader>
              <DialogTitle>{copy.chooseTitle(editorName)}</DialogTitle>
              <DialogDescription>{copy.chooseDescription}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                <button
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/60"
                  data-slot="ssh-choose-desktop"
                  type="button"
                  onClick={() => onPickDesktop?.(state.editorId)}
                >
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-semibold text-foreground">
                      {copy.chooseDesktopTitle(editorName)}
                    </span>
                    <span className="text-xs text-muted-foreground">{copy.chooseDesktopSub}</span>
                  </span>
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </button>
                <button
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/60"
                  data-slot="ssh-choose-web"
                  type="button"
                  onClick={() => onPickWeb?.()}
                >
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-semibold text-foreground">
                      {copy.chooseWebTitle}
                    </span>
                    <span className="text-xs text-muted-foreground">{copy.chooseWebSub}</span>
                  </span>
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </button>
              </div>
            </DialogPanel>
            {downloadUrl !== null ? (
              <DialogFooter variant="bare">
                <Button
                  render={
                    <a href={downloadUrl} rel="noreferrer" target="_blank">
                      {copy.downloadEditor(editorName)}
                    </a>
                  }
                  size="sm"
                  variant="ghost-muted"
                />
              </DialogFooter>
            ) : null}
          </>
        );
      }

      case "confirm-device": {
        const editorName = formatDesktopEditorDisplayName(state.editorId);
        return (
          <>
            <DialogHeader>
              <DialogTitle>{copy.confirmDeviceTitle}</DialogTitle>
              <DialogDescription>{copy.confirmDeviceDescription}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {entries.map((entry) => {
                  const row = formatIdentityRow(entry, copy);
                  return (
                    <div className="flex flex-col px-3.5 py-2.5 text-sm" key={entry.id}>
                      <span className="break-words font-medium text-foreground">{row.name}</span>
                      <span className="break-all text-xs text-muted-foreground">{row.detail}</span>
                    </div>
                  );
                })}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => onAddKeyForDevice?.(state.editorId)}>
                {copy.confirmDeviceAddKey}
              </Button>
              <Button data-slot="dialog-action" onClick={() => onConfirmDevice?.(state.editorId)}>
                {copy.confirmDeviceProceed(editorName)}
              </Button>
            </DialogFooter>
          </>
        );
      }

      case "add-key": {
        const { form } = state;
        const noKey = form.tab === "github" && form.noKeyUser.length > 0;
        const submitLabel = form.submitting
          ? form.tab === "github"
            ? copy.fetchingKeys
            : copy.savingKey
          : copy.saveAndOpen;
        return (
          <>
            <DialogHeader>
              <DialogTitle>{copy.addKeyTitle}</DialogTitle>
              <DialogDescription>{copy.addKeyDescription}</DialogDescription>
            </DialogHeader>
            <form
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (noKey || isKeyFormSubmitDisabled(form)) return;
                onSubmitForm("add-key");
              }}
            >
              <DialogPanel>
                <SshKeyFormFields copy={copy} dispatch={dispatch} form={form} idPrefix={idPrefix} />
              </DialogPanel>
              <DialogFooter>
                {noKey ? (
                  webVscodeAvailable ? (
                    <>
                      <Button variant="outline" onClick={() => dispatch({ type: "jump-manual" })}>
                        {copy.tabPublicKey}
                      </Button>
                      <Button data-slot="dialog-action" onClick={() => onPickWeb?.()}>
                        {copy.useWebEditor}
                      </Button>
                    </>
                  ) : (
                    <Button
                      data-slot="dialog-action"
                      onClick={() => dispatch({ type: "jump-manual" })}
                    >
                      {copy.tabPublicKey}
                    </Button>
                  )
                ) : (
                  <>
                    {webVscodeAvailable ? (
                      <Button variant="outline" onClick={() => onPickWeb?.()}>
                        {copy.useWebEditor}
                      </Button>
                    ) : null}
                    <Button
                      data-slot="dialog-action"
                      disabled={isKeyFormSubmitDisabled(form)}
                      type="submit"
                    >
                      {submitLabel}
                    </Button>
                  </>
                )}
              </DialogFooter>
            </form>
          </>
        );
      }

      case "manage": {
        const { form } = state;
        const noKey = form.tab === "github" && form.noKeyUser.length > 0;
        const submitLabel = form.submitting
          ? form.tab === "github"
            ? copy.fetchingKeys
            : copy.savingKey
          : copy.addButton;

        return (
          <>
            <DialogHeader>
              <DialogTitle>{copy.manageKeysTitle}</DialogTitle>
              <DialogDescription>
                {ownerEmail !== null
                  ? copy.manageSavedUnderEmail(ownerEmail)
                  : copy.manageSavedOnHost}
              </DialogDescription>
            </DialogHeader>
            <form
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!state.showAddForm || noKey || isKeyFormSubmitDisabled(form)) return;
                onSubmitForm("manage");
              }}
            >
              <DialogPanel>
                {state.listError.length > 0 ? (
                  <div
                    className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
                    role="alert"
                  >
                    <span>{state.listError}</span>
                    <Button size="xs" variant="outline" onClick={onRetryLoad}>
                      {copy.retryButton}
                    </Button>
                  </div>
                ) : null}

                {entries.length === 0 ? (
                  <p className="m-0 text-sm text-muted-foreground">{copy.manageEmpty}</p>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {entries.map((entry) => {
                      const row = formatIdentityRow(entry, copy);
                      const isConfirming = state.confirmRemoveId === entry.id;
                      const isRemoving = state.removingId === entry.id;
                      return (
                        <div
                          className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 text-sm"
                          key={entry.id}
                        >
                          <div className="flex min-w-0 flex-col">
                            <span className="break-words font-medium text-foreground">
                              {row.name}
                            </span>
                            <span className="break-all text-xs text-muted-foreground">
                              {row.detail}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {isConfirming ? (
                              <>
                                <Button
                                  disabled={isRemoving}
                                  size="xs"
                                  variant="destructive-outline"
                                  onClick={() => onConfirmRemove(entry.id)}
                                >
                                  {copy.confirmRemoveButton}
                                </Button>
                                <Button
                                  disabled={isRemoving}
                                  size="xs"
                                  variant="ghost-muted"
                                  onClick={() => dispatch({ type: "cancel-remove" })}
                                >
                                  {copy.cancelButton}
                                </Button>
                              </>
                            ) : (
                              <Button
                                disabled={state.removingId !== null}
                                size="xs"
                                variant="ghost-destructive"
                                onClick={() => dispatch({ type: "ask-remove", id: entry.id })}
                              >
                                {copy.removeButton}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {state.showAddForm ? (
                  <SshKeyFormFields
                    copy={copy}
                    dispatch={dispatch}
                    form={form}
                    idPrefix={idPrefix}
                  />
                ) : (
                  <div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => dispatch({ type: "open-manage-add" })}
                    >
                      {copy.addPublicKeyButton}
                    </Button>
                  </div>
                )}
              </DialogPanel>

              {state.showAddForm ? (
                <DialogFooter>
                  {entries.length > 0 ? (
                    <Button
                      variant="ghost-muted"
                      onClick={() => dispatch({ type: "cancel-manage-add" })}
                    >
                      {copy.cancelButton}
                    </Button>
                  ) : null}
                  {noKey ? (
                    <Button
                      data-slot="dialog-action"
                      onClick={() => dispatch({ type: "jump-manual" })}
                    >
                      {copy.tabPublicKey}
                    </Button>
                  ) : (
                    <Button
                      data-slot="dialog-action"
                      disabled={isKeyFormSubmitDisabled(form)}
                      type="submit"
                    >
                      {submitLabel}
                    </Button>
                  )}
                </DialogFooter>
              ) : null}
            </form>
          </>
        );
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-[460px]">{renderContent()}</DialogPopup>
    </Dialog>
  );
}
