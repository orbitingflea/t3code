import type { EditorId } from "@t3tools/contracts/editor";

import { isLikelyPrivateKey, type HelperOs } from "./sshKeyValidation";

export type KeyFormTab = "github" | "pubkey";

export interface KeyFormState {
  readonly tab: KeyFormTab;
  readonly githubInput: string;
  readonly pubkeyInput: string;
  readonly submitting: boolean;
  readonly errorMsg: string;
  readonly privateKeyDetected: boolean;
  readonly noKeyUser: string;
  readonly showCmdHelper: boolean;
  readonly cmdHelperOnTop: boolean;
  readonly cmdOs: HelperOs;
}

export type SshOnboardingDialogState =
  | { readonly kind: "closed" }
  | { readonly kind: "choose"; readonly editorId: EditorId }
  | { readonly kind: "confirm-device"; readonly editorId: EditorId }
  | { readonly kind: "add-key"; readonly editorId: EditorId; readonly form: KeyFormState }
  | {
      readonly kind: "manage";
      readonly showAddForm: boolean;
      readonly userToggledAddForm: boolean;
      readonly confirmRemoveId: string | null;
      readonly removingId: string | null;
      readonly listError: string;
      readonly form: KeyFormState;
    };

export type SshOnboardingDialogEvent =
  | { readonly type: "close" }
  | { readonly type: "open-choose"; readonly editorId: EditorId }
  | { readonly type: "open-confirm-device"; readonly editorId: EditorId }
  | { readonly type: "open-add-key"; readonly editorId: EditorId; readonly defaultOs: HelperOs }
  | {
      readonly type: "open-manage";
      readonly hasEntries: boolean;
      readonly loaded?: boolean;
      readonly defaultOs: HelperOs;
      readonly listError?: string;
    }
  | {
      readonly type: "manage-list-synced";
      readonly hasEntries: boolean;
      readonly listError?: string;
    }
  | { readonly type: "set-tab"; readonly tab: KeyFormTab }
  | { readonly type: "jump-manual" }
  | { readonly type: "set-github-input"; readonly value: string }
  | { readonly type: "set-pubkey-input"; readonly value: string }
  | { readonly type: "clear-pubkey-input" }
  | { readonly type: "toggle-cmd-helper" }
  | { readonly type: "set-cmd-os"; readonly os: HelperOs }
  | { readonly type: "submit-start" }
  | {
      readonly type: "submit-error";
      readonly errorMsg: string;
      readonly noKeyUser?: string;
    }
  | { readonly type: "submit-private-key" }
  | { readonly type: "submit-manage-success" }
  | { readonly type: "open-manage-add" }
  | { readonly type: "cancel-manage-add" }
  | { readonly type: "ask-remove"; readonly id: string }
  | { readonly type: "cancel-remove" }
  | { readonly type: "remove-start"; readonly id: string }
  | { readonly type: "remove-done"; readonly remainingCount: number }
  | { readonly type: "remove-error"; readonly errorMsg: string };

export const CLOSED_SSH_DIALOG_STATE: SshOnboardingDialogState = { kind: "closed" };

function createInitialKeyFormState(defaultOs: HelperOs): KeyFormState {
  return {
    tab: "github",
    githubInput: "",
    pubkeyInput: "",
    submitting: false,
    errorMsg: "",
    privateKeyDetected: false,
    noKeyUser: "",
    showCmdHelper: false,
    cmdHelperOnTop: false,
    cmdOs: defaultOs,
  };
}

function updateForm(
  state: SshOnboardingDialogState,
  updater: (form: KeyFormState) => KeyFormState,
): SshOnboardingDialogState {
  if (state.kind === "add-key") {
    return { ...state, form: updater(state.form) };
  }
  if (state.kind === "manage") {
    return { ...state, form: updater(state.form) };
  }
  return state;
}

export function isKeyFormSubmitDisabled(form: KeyFormState): boolean {
  if (form.submitting) return true;
  if (form.tab === "github") {
    return form.githubInput.trim().length === 0 || form.noKeyUser.length > 0;
  }
  return form.pubkeyInput.trim().length === 0 || form.privateKeyDetected;
}

export function reduceSshOnboardingDialog(
  state: SshOnboardingDialogState,
  event: SshOnboardingDialogEvent,
): SshOnboardingDialogState {
  switch (event.type) {
    case "close":
      // Closing always drops all form state (including any pasted private key text).
      return CLOSED_SSH_DIALOG_STATE;

    case "open-choose":
      return { kind: "choose", editorId: event.editorId };

    case "open-confirm-device":
      return { kind: "confirm-device", editorId: event.editorId };

    case "open-add-key":
      return {
        kind: "add-key",
        editorId: event.editorId,
        form: createInitialKeyFormState(event.defaultOs),
      };

    case "open-manage":
      return {
        kind: "manage",
        showAddForm: (event.loaded ?? true) && !event.hasEntries && !event.listError,
        userToggledAddForm: false,
        confirmRemoveId: null,
        removingId: null,
        listError: event.listError ?? "",
        form: createInitialKeyFormState(event.defaultOs),
      };

    case "manage-list-synced": {
      if (state.kind !== "manage") return state;
      return {
        ...state,
        listError: event.listError ?? "",
        showAddForm: event.listError
          ? false
          : state.userToggledAddForm
            ? state.showAddForm || !event.hasEntries
            : !event.hasEntries,
      };
    }

    case "set-tab":
      return updateForm(state, (form) => {
        if (event.tab === "github") {
          return {
            ...form,
            tab: "github",
            // Wipe pasted key buffer when leaving the manual tab if a private key was detected.
            pubkeyInput: form.privateKeyDetected ? "" : form.pubkeyInput,
            privateKeyDetected: false,
            submitting: false,
            errorMsg: "",
            noKeyUser: "",
            cmdHelperOnTop: false,
          };
        }
        return {
          ...form,
          tab: "pubkey",
          submitting: false,
          errorMsg: "",
          noKeyUser: "",
          privateKeyDetected: isLikelyPrivateKey(form.pubkeyInput),
        };
      });

    case "jump-manual":
      return updateForm(state, (form) => ({
        ...form,
        tab: "pubkey",
        showCmdHelper: true,
        cmdHelperOnTop: true,
        submitting: false,
        errorMsg: "",
        noKeyUser: "",
        privateKeyDetected: isLikelyPrivateKey(form.pubkeyInput),
      }));

    case "set-github-input":
      return updateForm(state, (form) => ({
        ...form,
        githubInput: event.value,
        errorMsg: "",
        noKeyUser: "",
      }));

    case "set-pubkey-input":
      return updateForm(state, (form) => ({
        ...form,
        pubkeyInput: event.value,
        privateKeyDetected: isLikelyPrivateKey(event.value),
        errorMsg: "",
      }));

    case "clear-pubkey-input":
      return updateForm(state, (form) => ({
        ...form,
        pubkeyInput: "",
        privateKeyDetected: false,
        errorMsg: "",
      }));

    case "toggle-cmd-helper":
      return updateForm(state, (form) => ({
        ...form,
        showCmdHelper: !form.showCmdHelper,
      }));

    case "set-cmd-os":
      return updateForm(state, (form) => ({
        ...form,
        cmdOs: event.os,
      }));

    case "submit-start":
      return updateForm(state, (form) => ({
        ...form,
        submitting: true,
        errorMsg: "",
        noKeyUser: "",
      }));

    case "submit-error":
      return updateForm(state, (form) => ({
        ...form,
        submitting: false,
        errorMsg: event.errorMsg,
        noKeyUser: event.noKeyUser ?? "",
      }));

    case "submit-private-key":
      return updateForm(state, (form) => ({
        ...form,
        submitting: false,
        privateKeyDetected: true,
        errorMsg: "",
      }));

    case "submit-manage-success":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        showAddForm: false,
        userToggledAddForm: false,
        confirmRemoveId: null,
        form: createInitialKeyFormState(state.form.cmdOs),
      };

    case "open-manage-add":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        showAddForm: true,
        userToggledAddForm: true,
        confirmRemoveId: null,
        listError: "",
        form: createInitialKeyFormState(state.form.cmdOs),
      };

    case "cancel-manage-add":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        showAddForm: false,
        userToggledAddForm: true,
        form: createInitialKeyFormState(state.form.cmdOs),
      };

    case "ask-remove":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        confirmRemoveId: event.id,
        listError: "",
      };

    case "cancel-remove":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        confirmRemoveId: null,
      };

    case "remove-start":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        removingId: event.id,
        listError: "",
      };

    case "remove-done":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        removingId: null,
        confirmRemoveId: null,
        showAddForm: event.remainingCount === 0 ? true : state.showAddForm,
      };

    case "remove-error":
      if (state.kind !== "manage") return state;
      return {
        ...state,
        removingId: null,
        confirmRemoveId: null,
        listError: event.errorMsg,
      };
  }
}
