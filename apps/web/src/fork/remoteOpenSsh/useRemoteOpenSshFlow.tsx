import { buildRemoteOpenUrl, type EditorId, type EnvironmentId } from "@t3tools/contracts";
import { type ReactNode, useReducer, useRef } from "react";

import { VisualStudioCode, type Icon } from "~/components/Icons";
import { toastManager } from "~/components/ui/toast";
import { openRemoteEditorUrl, type RemoteOpenState } from "~/remoteOpen";

import {
  setDeviceKeyConfirmedStorage,
  useDeviceKeyConfirmed,
  useRemoteEditorModePreference,
  useRemoteSshLaunchHintSeen,
} from "./sshDeviceStorage";
import {
  addGitHubSshIdentity,
  addPublicKeySshIdentity,
  deleteSshIdentity,
  openWebVscodeTab,
  type SshIdentityErrorCode,
} from "./sshIdentityClient";
import {
  detectDefaultHelperOs,
  parseGitHubUsernameInput,
  parsePastedPublicKey,
} from "./sshKeyValidation";
import {
  formatDesktopEditorDisplayName,
  isVsCodeFamilyEditor,
  useSshOnboardingCopy,
  type SshOnboardingCopy,
} from "./sshOnboardingCopy";
import { SshOnboardingDialog } from "./SshOnboardingDialog";
import {
  CLOSED_SSH_DIALOG_STATE,
  reduceSshOnboardingDialog,
  type KeyFormState,
} from "./sshOnboardingMachine";
import {
  applyRemoteSshEntries,
  ensureRemoteSshCapabilities,
  refreshRemoteSshCapabilities,
  useRemoteSshCapabilities,
} from "./useRemoteSshCapabilities";
import { useTouchNarrowViewport } from "./useTouchNarrowViewport";

function mapGitHubErrorCode(
  code: SshIdentityErrorCode | "network_error",
  username: string,
  copy: SshOnboardingCopy,
): { readonly errorMsg: string; readonly noKeyUser?: string } {
  switch (code) {
    case "github_no_keys":
      return { errorMsg: "", noKeyUser: username };
    case "github_not_found":
      return { errorMsg: copy.errGithubNotFound(username) };
    case "github_fetch_failed":
      return { errorMsg: copy.errGithubNetwork };
    case "duplicate":
      return { errorMsg: copy.errGithubDuplicate(username) };
    case "invalid_username":
      return { errorMsg: copy.errGithubInvalid };
    default:
      return { errorMsg: copy.errGenericRequest };
  }
}

function mapPublicKeyErrorCode(
  code: SshIdentityErrorCode | "network_error",
  copy: SshOnboardingCopy,
): string {
  switch (code) {
    case "duplicate":
      return copy.errPubkeyDuplicate;
    case "invalid_public_key":
      return copy.errPubkeyInvalidBody;
    default:
      return copy.errGenericRequest;
  }
}

async function submitSshIdentityForm(input: {
  readonly environmentId: EnvironmentId;
  readonly copy: SshOnboardingCopy;
  readonly entries: ReturnType<typeof useRemoteSshCapabilities>["entries"];
  readonly dispatch: (event: Parameters<typeof reduceSshOnboardingDialog>[1]) => void;
  readonly mode: "add-key" | "manage";
  readonly form: KeyFormState;
  readonly editorId: EditorId | null;
  readonly isStillOpen: () => boolean;
  readonly onAddKeySaved?: (editorId: EditorId) => void;
}) {
  const {
    environmentId,
    copy,
    entries,
    dispatch,
    mode,
    form,
    editorId,
    isStillOpen,
    onAddKeySaved,
  } = input;
  if (form.tab === "github") {
    const parsed = parseGitHubUsernameInput(form.githubInput);
    if (parsed.kind === "empty") {
      dispatch({ type: "submit-error", errorMsg: copy.errGithubEmpty });
      return;
    }
    if (parsed.kind === "invalid") {
      dispatch({ type: "submit-error", errorMsg: copy.errGithubInvalid });
      return;
    }
    const normalizedLower = parsed.username.toLowerCase();
    const duplicate = entries.some(
      (entry) => entry.kind === "github" && entry.username.toLowerCase() === normalizedLower,
    );
    if (duplicate) {
      dispatch({ type: "submit-error", errorMsg: copy.errGithubDuplicate(parsed.username) });
      return;
    }

    dispatch({ type: "submit-start" });
    const result = await addGitHubSshIdentity(environmentId, parsed.username);
    if (!isStillOpen()) return;
    if (!result.ok) {
      const mapped = mapGitHubErrorCode(result.code, parsed.username, copy);
      dispatch({
        type: "submit-error",
        errorMsg: mapped.errorMsg,
        ...(mapped.noKeyUser !== undefined ? { noKeyUser: mapped.noKeyUser } : {}),
      });
      return;
    }
    applyRemoteSshEntries(environmentId, (prev) => [...prev, result.value]);
    setDeviceKeyConfirmedStorage(environmentId, true);
    if (mode === "add-key" && editorId !== null) {
      dispatch({ type: "close" });
      onAddKeySaved?.(editorId);
    } else {
      dispatch({ type: "submit-manage-success" });
    }
    return;
  }

  const parsed = parsePastedPublicKey(form.pubkeyInput);
  if (parsed.kind === "private-key") {
    dispatch({ type: "submit-private-key" });
    return;
  }
  if (parsed.kind === "empty") {
    dispatch({ type: "submit-error", errorMsg: copy.errPubkeyEmpty });
    return;
  }
  if (parsed.kind === "invalid-prefix") {
    dispatch({ type: "submit-error", errorMsg: copy.errPubkeyInvalidPrefix });
    return;
  }
  if (parsed.kind === "multiple-keys") {
    dispatch({ type: "submit-error", errorMsg: copy.errPubkeyMultiple });
    return;
  }
  if (parsed.kind === "invalid-body") {
    dispatch({ type: "submit-error", errorMsg: copy.errPubkeyInvalidBody });
    return;
  }

  const duplicate = entries.some(
    (entry) =>
      entry.kind === "public-key" &&
      entry.key.keyType === parsed.keyType &&
      entry.key.keyData === parsed.body,
  );
  if (duplicate) {
    dispatch({ type: "submit-error", errorMsg: copy.errPubkeyDuplicate });
    return;
  }

  dispatch({ type: "submit-start" });
  const result = await addPublicKeySshIdentity(
    environmentId,
    parsed.canonicalWithComment,
    parsed.comment,
  );
  if (!isStillOpen()) return;
  if (!result.ok) {
    if (result.code === "private_key_rejected") {
      dispatch({ type: "submit-private-key" });
      return;
    }
    dispatch({ type: "submit-error", errorMsg: mapPublicKeyErrorCode(result.code, copy) });
    return;
  }
  applyRemoteSshEntries(environmentId, (prev) => [...prev, result.value]);
  setDeviceKeyConfirmedStorage(environmentId, true);
  if (mode === "add-key" && editorId !== null) {
    dispatch({ type: "close" });
    onAddKeySaved?.(editorId);
  } else {
    dispatch({ type: "submit-manage-success" });
  }
}

async function removeSshIdentityEntry(input: {
  readonly environmentId: EnvironmentId;
  readonly copy: SshOnboardingCopy;
  readonly dispatch: (event: Parameters<typeof reduceSshOnboardingDialog>[1]) => void;
  readonly id: string;
  readonly isStillOpen: () => boolean;
}) {
  const { environmentId, copy, dispatch, id, isStillOpen } = input;
  dispatch({ type: "remove-start", id });
  const result = await deleteSshIdentity(environmentId, id);
  if (!isStillOpen()) return;
  if (!result.ok) {
    dispatch({ type: "remove-error", errorMsg: copy.errGenericRequest });
    return;
  }
  const remaining = applyRemoteSshEntries(environmentId, (prev) =>
    prev.filter((item) => item.id !== id),
  );
  if (remaining.length === 0) {
    setDeviceKeyConfirmedStorage(environmentId, false);
  }
  dispatch({ type: "remove-done", remainingCount: remaining.length });
}

export interface RemoteOpenSshFlow {
  readonly isTouchWebOnly: boolean;
  readonly webVscodeAvailable: boolean;
  readonly webEditorSelected: boolean;
  readonly identitiesSupported: boolean;
  readonly webEditorLabel: string;
  readonly openInWebLabel: string;
  readonly webPrimaryIcon: Icon;
  readonly openWebEditor: (persistPreference?: boolean) => boolean;
  readonly handleRemotePrimaryClick: () => Promise<boolean>;
  readonly handleRemoteEditorSelect: (editorId: EditorId) => Promise<boolean>;
  readonly openManageKeys: () => void;
  readonly dialogNode: ReactNode;
}

export function useRemoteOpenSshFlow({
  environmentId,
  remote,
  openInCwd,
  openInCwdIsFile,
  preferredEditor,
  setPreferredEditor,
  markRemoteHintSeen,
}: {
  readonly environmentId: EnvironmentId;
  readonly remote: RemoteOpenState;
  readonly openInCwd: string | null;
  readonly openInCwdIsFile: boolean;
  readonly preferredEditor: EditorId | null;
  readonly setPreferredEditor: (editor: EditorId) => void;
  readonly markRemoteHintSeen: () => void;
}): RemoteOpenSshFlow {
  const copy = useSshOnboardingCopy();
  const isRemote = remote.mode !== "local-exec";
  const capabilities = useRemoteSshCapabilities(environmentId, isRemote);
  const isTouchNarrow = useTouchNarrowViewport();
  const [deviceKeyConfirmed, setDeviceKeyConfirmed] = useDeviceKeyConfirmed(environmentId);
  const [remoteModePreference, setRemoteModePreference] =
    useRemoteEditorModePreference(environmentId);
  const [launchHintSeen, markLaunchHintSeen] = useRemoteSshLaunchHintSeen(environmentId);

  const [dialogState, dispatch] = useReducer(reduceSshOnboardingDialog, CLOSED_SSH_DIALOG_STATE);
  const dialogSessionRef = useRef<symbol>(Symbol("closed"));
  const activeToastIdRef = useRef<ReturnType<typeof toastManager.add> | null>(null);

  const webVscodeUrl = isRemote ? capabilities.webVscodeUrl : null;
  const webVscodeAvailable = webVscodeUrl !== null;
  const isTouchWebOnly = isRemote && isTouchNarrow && webVscodeAvailable;
  const webEditorSelected =
    webVscodeAvailable && (isTouchWebOnly || remoteModePreference === "vscode-web");

  const dismissLaunchToast = () => {
    const id = activeToastIdRef.current;
    if (id !== null) {
      toastManager.close(id);
      activeToastIdRef.current = null;
    }
  };

  const openManageKeys = () => {
    dismissLaunchToast();
    const session = Symbol("manage");
    dialogSessionRef.current = session;
    dispatch({
      type: "open-manage",
      hasEntries: capabilities.entries.length > 0,
      loaded: capabilities.loaded,
      defaultOs: detectDefaultHelperOs(),
    });
    void refreshRemoteSshCapabilities(environmentId).then((fresh) => {
      if (dialogSessionRef.current !== session) return;
      dispatch({
        type: "manage-list-synced",
        hasEntries: fresh.entries.length > 0,
        ...(fresh.loadError !== null ? { listError: copy.manageLoadError } : {}),
      });
    });
  };

  const openWebEditor = (persistPreference = false): boolean => {
    if (webVscodeUrl === null) return false;
    if (persistPreference && !isTouchNarrow) {
      setRemoteModePreference("vscode-web");
    }
    dialogSessionRef.current = Symbol("closed");
    dispatch({ type: "close" });
    dismissLaunchToast();
    return openWebVscodeTab(webVscodeUrl, openInCwd);
  };

  const showLaunchToast = (editorId: EditorId, firstTime: boolean) => {
    dismissLaunchToast();
    const editorName = formatDesktopEditorDisplayName(editorId);
    const hasWeb = webVscodeUrl !== null;
    if (firstTime) {
      activeToastIdRef.current = toastManager.add({
        type: "info",
        title: copy.toastTitle(editorName),
        description: (
          <span className="mt-1 flex flex-col gap-1 text-xs leading-relaxed">
            {copy.toastFirstSteps(editorName, isVsCodeFamilyEditor(editorId)).map((step, index) => (
              <span key={step}>
                {index + 1}. {step}
              </span>
            ))}
          </span>
        ),
        timeout: 12_000,
        actionProps: hasWeb
          ? {
              children: copy.useWebEditor,
              onClick: () => {
                dismissLaunchToast();
                openWebEditor(true);
              },
            }
          : {
              children: copy.manageKeysAction,
              onClick: () => {
                dismissLaunchToast();
                openManageKeys();
              },
            },
        data: {
          actionLayout: "stacked-end",
          actionVariant: "outline",
          ...(hasWeb
            ? {
                secondaryActionVariant: "ghost" as const,
                secondaryActionProps: {
                  children: copy.manageKeysAction,
                  onClick: () => {
                    dismissLaunchToast();
                    openManageKeys();
                  },
                },
              }
            : {}),
        },
      });
      return;
    }

    activeToastIdRef.current = toastManager.add({
      type: "info",
      title: copy.toastTitle(editorName),
      description: hasWeb ? copy.toastRepeatBodyWithWeb : copy.toastRepeatBodyDesktopOnly,
      timeout: 8_000,
      actionProps: hasWeb
        ? {
            children: copy.useWebEditor,
            onClick: () => {
              dismissLaunchToast();
              openWebEditor(true);
            },
          }
        : {
            children: copy.checkKeys,
            onClick: () => {
              dismissLaunchToast();
              openManageKeys();
            },
          },
      data: {
        actionLayout: "stacked-end",
        actionVariant: "outline",
        ...(hasWeb
          ? {
              secondaryActionVariant: "ghost" as const,
              secondaryActionProps: {
                children: copy.checkKeys,
                onClick: () => {
                  dismissLaunchToast();
                  openManageKeys();
                },
              },
            }
          : {}),
      },
    });
  };

  const launchDesktopEditorDirect = async (
    editorId: EditorId,
    options: { readonly showToast: boolean },
  ): Promise<boolean> => {
    if (!openInCwd || remote.mode !== "remote-links") return false;
    const url = buildRemoteOpenUrl({
      editor: editorId,
      ...remote.host,
      absolutePath: openInCwd,
      isFile: openInCwdIsFile,
    });
    if (url === undefined) return false;
    const opened = await openRemoteEditorUrl(url);
    if (!opened) return false;
    markRemoteHintSeen();
    setPreferredEditor(editorId);
    setRemoteModePreference("desktop");
    if (options.showToast) {
      const firstTime = !launchHintSeen;
      markLaunchHintSeen();
      showLaunchToast(editorId, firstTime);
    }
    return true;
  };

  const launchDesktopWithKeyCheck = async (editorId: EditorId): Promise<boolean> => {
    if (isTouchWebOnly) {
      return openWebEditor(false);
    }
    if (!openInCwd || remote.mode !== "remote-links") return false;

    const snapshot = capabilities.loaded
      ? capabilities
      : await ensureRemoteSshCapabilities(environmentId);

    // Gracefully fall back to direct launch if the remote server does not expose /api/ssh-identities.
    if (snapshot.identitiesSupported !== true) {
      return launchDesktopEditorDirect(editorId, { showToast: false });
    }

    if (snapshot.entries.length === 0) {
      dismissLaunchToast();
      dialogSessionRef.current = Symbol("add-key");
      dispatch({
        type: "open-add-key",
        editorId,
        defaultOs: detectDefaultHelperOs(),
      });
      return false;
    }

    if (!deviceKeyConfirmed) {
      dismissLaunchToast();
      dialogSessionRef.current = Symbol("confirm-device");
      dispatch({ type: "open-confirm-device", editorId });
      return false;
    }

    dialogSessionRef.current = Symbol("closed");
    dispatch({ type: "close" });
    return launchDesktopEditorDirect(editorId, { showToast: true });
  };

  const handleRemotePrimaryClick = async (): Promise<boolean> => {
    if (isTouchWebOnly) {
      return openWebEditor(false);
    }
    if (webEditorSelected) {
      return openWebEditor(false);
    }
    if (!preferredEditor) {
      return webVscodeAvailable ? openWebEditor(false) : false;
    }
    if (webVscodeAvailable && remoteModePreference === null) {
      dismissLaunchToast();
      dialogSessionRef.current = Symbol("choose");
      dispatch({ type: "open-choose", editorId: preferredEditor });
      return false;
    }
    return launchDesktopWithKeyCheck(preferredEditor);
  };

  const handleRemoteEditorSelect = async (editorId: EditorId): Promise<boolean> => {
    return launchDesktopWithKeyCheck(editorId);
  };

  const handleDialogDispatch = (event: Parameters<typeof reduceSshOnboardingDialog>[1]) => {
    if (event.type === "close") {
      dialogSessionRef.current = Symbol("closed");
    }
    dispatch(event);
  };

  const dialogNode = isRemote ? (
    <SshOnboardingDialog
      dispatch={handleDialogDispatch}
      entries={capabilities.entries}
      ownerEmail={capabilities.ownerEmail}
      state={dialogState}
      webVscodeAvailable={webVscodeAvailable}
      onAddKeyForDevice={(editorId) => {
        dialogSessionRef.current = Symbol("add-key");
        dispatch({
          type: "open-add-key",
          editorId,
          defaultOs: detectDefaultHelperOs(),
        });
      }}
      onConfirmDevice={(editorId) => {
        setDeviceKeyConfirmed(true);
        dialogSessionRef.current = Symbol("closed");
        dispatch({ type: "close" });
        void launchDesktopEditorDirect(editorId, { showToast: true });
      }}
      onConfirmRemove={(id) => {
        const session = dialogSessionRef.current;
        void removeSshIdentityEntry({
          environmentId,
          copy,
          dispatch,
          id,
          isStillOpen: () => dialogSessionRef.current === session,
        });
      }}
      onPickDesktop={(editorId) => {
        void launchDesktopWithKeyCheck(editorId);
      }}
      onPickWeb={() => {
        openWebEditor(true);
      }}
      onRetryLoad={() => {
        const session = dialogSessionRef.current;
        void refreshRemoteSshCapabilities(environmentId).then((fresh) => {
          if (dialogSessionRef.current !== session) return;
          dispatch({
            type: "manage-list-synced",
            hasEntries: fresh.entries.length > 0,
            ...(fresh.loadError !== null ? { listError: copy.manageLoadError } : {}),
          });
        });
      }}
      onSubmitForm={(mode) => {
        if (dialogState.kind !== mode) return;
        const session = dialogSessionRef.current;
        const editorId = dialogState.kind === "add-key" ? dialogState.editorId : null;
        void submitSshIdentityForm({
          environmentId,
          copy,
          entries: capabilities.entries,
          dispatch,
          mode,
          form: dialogState.form,
          editorId,
          isStillOpen: () => dialogSessionRef.current === session,
          onAddKeySaved: (savedEditorId) => {
            void launchDesktopEditorDirect(savedEditorId, { showToast: true });
          },
        });
      }}
    />
  ) : null;

  return {
    isTouchWebOnly,
    webVscodeAvailable,
    webEditorSelected,
    identitiesSupported: capabilities.identitiesSupported === true,
    webEditorLabel: copy.webEditorName,
    openInWebLabel: copy.openInWebEditor,
    webPrimaryIcon: VisualStudioCode,
    openWebEditor,
    handleRemotePrimaryClick,
    handleRemoteEditorSelect,
    openManageKeys,
    dialogNode,
  };
}

/** Shared MANAGE SSH keys dialog controller for Settings > General > Open in editor (SSH). */
export function useManageSshKeysDialog(environmentId: EnvironmentId): {
  readonly openManageDialog: () => void;
  readonly dialogNode: ReactNode;
} {
  const copy = useSshOnboardingCopy();
  const capabilities = useRemoteSshCapabilities(environmentId, false);
  const [dialogState, dispatch] = useReducer(reduceSshOnboardingDialog, CLOSED_SSH_DIALOG_STATE);
  const dialogSessionRef = useRef<symbol>(Symbol("closed"));

  const openManageDialog = () => {
    const session = Symbol("manage-settings");
    dialogSessionRef.current = session;
    dispatch({
      type: "open-manage",
      hasEntries: capabilities.entries.length > 0,
      loaded: capabilities.loaded,
      defaultOs: detectDefaultHelperOs(),
    });
    void refreshRemoteSshCapabilities(environmentId).then((fresh) => {
      if (dialogSessionRef.current !== session) return;
      dispatch({
        type: "manage-list-synced",
        hasEntries: fresh.entries.length > 0,
        ...(fresh.loadError !== null ? { listError: copy.manageLoadError } : {}),
      });
    });
  };

  const handleDialogDispatch = (event: Parameters<typeof reduceSshOnboardingDialog>[1]) => {
    if (event.type === "close") {
      dialogSessionRef.current = Symbol("closed");
    }
    dispatch(event);
  };

  const dialogNode = (
    <SshOnboardingDialog
      dispatch={handleDialogDispatch}
      entries={capabilities.entries}
      ownerEmail={capabilities.ownerEmail}
      state={dialogState}
      webVscodeAvailable={false}
      onConfirmRemove={(id) => {
        const session = dialogSessionRef.current;
        void removeSshIdentityEntry({
          environmentId,
          copy,
          dispatch,
          id,
          isStillOpen: () => dialogSessionRef.current === session,
        });
      }}
      onRetryLoad={() => {
        const session = dialogSessionRef.current;
        void refreshRemoteSshCapabilities(environmentId).then((fresh) => {
          if (dialogSessionRef.current !== session) return;
          dispatch({
            type: "manage-list-synced",
            hasEntries: fresh.entries.length > 0,
            ...(fresh.loadError !== null ? { listError: copy.manageLoadError } : {}),
          });
        });
      }}
      onSubmitForm={(mode) => {
        if (dialogState.kind !== mode) return;
        const session = dialogSessionRef.current;
        void submitSshIdentityForm({
          environmentId,
          copy,
          entries: capabilities.entries,
          dispatch,
          mode,
          form: dialogState.form,
          editorId: null,
          isStillOpen: () => dialogSessionRef.current === session,
        });
      }}
    />
  );

  return { openManageDialog, dialogNode };
}
