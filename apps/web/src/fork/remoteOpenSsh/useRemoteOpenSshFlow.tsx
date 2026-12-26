import { buildRemoteOpenUrl, type EditorId } from "@t3tools/contracts/editor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ReactNode, useEffect, useReducer, useRef, useState } from "react";

import { VisualStudioCode, type Icon } from "~/components/Icons";
import { openRemoteEditorUrl, type RemoteOpenState } from "~/remoteOpen";

import {
  claimRemoteSshLaunchHint,
  setDeviceKeyConfirmedStorage,
  useDeviceKeyConfirmed,
  useRemoteEditorModePreference,
} from "./sshDeviceStorage";
import {
  addGitHubSshIdentity,
  addPublicKeySshIdentity,
  deleteSshIdentity,
  openWebVscodeTab,
  type SshIdentityEntry,
  type SshIdentityErrorCode,
} from "./sshIdentityClient";
import {
  detectDefaultHelperOs,
  parseGitHubUsernameInput,
  parsePastedPublicKey,
} from "./sshKeyValidation";
import { useSshOnboardingCopy, type SshOnboardingCopy } from "./sshOnboardingCopy";
import { SSH_LAUNCH_HINT_TIMEOUT_MS, SshLaunchHintCard } from "./SshLaunchHintCard";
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

function appendSshIdentityEntry(
  prev: ReadonlyArray<SshIdentityEntry>,
  entry: SshIdentityEntry,
): ReadonlyArray<SshIdentityEntry> {
  return prev.some((item) => item.id === entry.id) ? prev : [...prev, entry];
}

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
    if (!result.ok) {
      if (!isStillOpen()) return;
      const mapped = mapGitHubErrorCode(result.code, parsed.username, copy);
      dispatch({
        type: "submit-error",
        errorMsg: mapped.errorMsg,
        ...(mapped.noKeyUser !== undefined ? { noKeyUser: mapped.noKeyUser } : {}),
      });
      return;
    }
    applyRemoteSshEntries(environmentId, (prev) => appendSshIdentityEntry(prev, result.value));
    setDeviceKeyConfirmedStorage(environmentId, true);
    if (!isStillOpen()) return;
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
  if (!result.ok) {
    if (!isStillOpen()) return;
    if (result.code === "private_key_rejected") {
      dispatch({ type: "submit-private-key" });
      return;
    }
    dispatch({ type: "submit-error", errorMsg: mapPublicKeyErrorCode(result.code, copy) });
    return;
  }
  applyRemoteSshEntries(environmentId, (prev) => appendSshIdentityEntry(prev, result.value));
  setDeviceKeyConfirmedStorage(environmentId, true);
  if (!isStillOpen()) return;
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
  const deleted = await deleteSshIdentity(environmentId, id);
  if (!deleted) {
    if (!isStillOpen()) return;
    dispatch({ type: "remove-error", errorMsg: copy.errGenericRequest });
    return;
  }
  const remaining = applyRemoteSshEntries(environmentId, (prev) =>
    prev.filter((item) => item.id !== id),
  );
  if (remaining.length === 0) {
    setDeviceKeyConfirmedStorage(environmentId, false);
  }
  if (!isStillOpen()) return;
  dispatch({ type: "remove-done", remainingCount: remaining.length });
}

interface RemoteOpenSshFlow {
  readonly isTouchWebOnly: boolean;
  readonly webVscodeAvailable: boolean;
  readonly webEditorSelected: boolean;
  readonly identitiesSupported: boolean;
  readonly webEditorLabel: string;
  readonly openInWebLabel: string;
  readonly webPrimaryIcon: Icon;
  readonly openWebEditor: (persistPreference: boolean) => boolean;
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
  readonly remote: Exclude<RemoteOpenState, { readonly mode: "local-exec" }>;
  readonly openInCwd: string | null;
  readonly openInCwdIsFile: boolean;
  readonly preferredEditor: EditorId | null;
  readonly setPreferredEditor: (editor: EditorId) => void;
  readonly markRemoteHintSeen: () => void;
}): RemoteOpenSshFlow {
  const copy = useSshOnboardingCopy();
  const capabilities = useRemoteSshCapabilities(environmentId, true);
  const isTouchNarrow = useTouchNarrowViewport();
  const [deviceKeyConfirmed, setDeviceKeyConfirmed] = useDeviceKeyConfirmed(environmentId);
  const [remoteModePreference, setRemoteModePreference] =
    useRemoteEditorModePreference(environmentId);

  const [dialogState, dispatch] = useReducer(reduceSshOnboardingDialog, CLOSED_SSH_DIALOG_STATE);
  const dialogSessionRef = useRef<symbol>(Symbol("closed"));
  const [launchHint, setLaunchHint] = useState<{
    readonly environmentId: EnvironmentId;
    readonly editorId: EditorId;
  } | null>(null);
  const launchHintTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the first-launch hint auto-dismiss timer on unmount
  useEffect(() => {
    return () => {
      if (launchHintTimerRef.current !== null) {
        window.clearTimeout(launchHintTimerRef.current);
      }
    };
  }, []);

  const webVscodeUrl = capabilities.webVscodeUrl;
  const webVscodeAvailable = webVscodeUrl !== null;
  const isTouchWebOnly = isTouchNarrow && webVscodeAvailable;
  const webEditorSelected =
    webVscodeAvailable &&
    (isTouchWebOnly ||
      remote.mode === "remote-unavailable" ||
      remoteModePreference === "vscode-web");

  const dismissLaunchHint = () => {
    if (launchHintTimerRef.current !== null) {
      window.clearTimeout(launchHintTimerRef.current);
      launchHintTimerRef.current = null;
    }
    setLaunchHint(null);
  };

  const openManageKeys = () => {
    dismissLaunchHint();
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

  const openWebEditor = (persistPreference: boolean): boolean => {
    if (webVscodeUrl === null) return false;
    if (persistPreference && !isTouchNarrow) {
      setRemoteModePreference("vscode-web");
    }
    dialogSessionRef.current = Symbol("closed");
    dispatch({ type: "close" });
    dismissLaunchHint();
    return openWebVscodeTab(webVscodeUrl, openInCwd, openInCwdIsFile);
  };

  const showLaunchHint = (editorId: EditorId) => {
    if (launchHintTimerRef.current !== null) {
      window.clearTimeout(launchHintTimerRef.current);
    }
    setLaunchHint({ environmentId, editorId });
    launchHintTimerRef.current = window.setTimeout(() => {
      launchHintTimerRef.current = null;
      setLaunchHint(null);
    }, SSH_LAUNCH_HINT_TIMEOUT_MS);
  };

  const launchDesktopEditorDirect = async (
    editorId: EditorId,
    options: { readonly showLaunchHint: boolean },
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
    if (options.showLaunchHint && claimRemoteSshLaunchHint(environmentId)) {
      showLaunchHint(editorId);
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
      return launchDesktopEditorDirect(editorId, { showLaunchHint: false });
    }

    if (snapshot.entries.length === 0) {
      dismissLaunchHint();
      dialogSessionRef.current = Symbol("add-key");
      dispatch({
        type: "open-add-key",
        editorId,
        defaultOs: detectDefaultHelperOs(),
      });
      return false;
    }

    if (!deviceKeyConfirmed) {
      dismissLaunchHint();
      dialogSessionRef.current = Symbol("confirm-device");
      dispatch({ type: "open-confirm-device", editorId });
      return false;
    }

    dialogSessionRef.current = Symbol("closed");
    dispatch({ type: "close" });
    return launchDesktopEditorDirect(editorId, { showLaunchHint: true });
  };

  const handleRemotePrimaryClick = async (): Promise<boolean> => {
    if (webEditorSelected) {
      return openWebEditor(false);
    }
    if (!preferredEditor) {
      return webVscodeAvailable ? openWebEditor(false) : false;
    }
    if (webVscodeAvailable && remoteModePreference === null) {
      dismissLaunchHint();
      dialogSessionRef.current = Symbol("choose");
      dispatch({ type: "open-choose", editorId: preferredEditor });
      return false;
    }
    return launchDesktopWithKeyCheck(preferredEditor);
  };

  const handleDialogDispatch = (event: Parameters<typeof reduceSshOnboardingDialog>[1]) => {
    if (event.type === "close") {
      dialogSessionRef.current = Symbol("closed");
    }
    dispatch(event);
  };

  const visibleLaunchHintEditorId =
    launchHint !== null && launchHint.environmentId === environmentId ? launchHint.editorId : null;

  const dialogNode = (
    <>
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
          void launchDesktopEditorDirect(editorId, { showLaunchHint: true });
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
              void launchDesktopEditorDirect(savedEditorId, { showLaunchHint: true });
            },
          });
        }}
      />
      <SshLaunchHintCard
        editorId={visibleLaunchHintEditorId}
        webVscodeAvailable={webVscodeAvailable}
        onDismiss={dismissLaunchHint}
        onManageKeys={openManageKeys}
        onUseWebEditor={() => {
          openWebEditor(true);
        }}
      />
    </>
  );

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
    handleRemoteEditorSelect: launchDesktopWithKeyCheck,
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
