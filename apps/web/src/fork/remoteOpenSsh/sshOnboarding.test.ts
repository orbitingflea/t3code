import { describe, expect, it, vi } from "vite-plus/test";

import { openWebVscodeTab, resolveWebVscodeBaseUrl } from "./sshIdentityClient";
import {
  isLikelyPrivateKey,
  parseGitHubUsernameInput,
  parsePastedPublicKey,
} from "./sshKeyValidation";
import {
  CLOSED_SSH_DIALOG_STATE,
  isKeyFormSubmitDisabled,
  reduceSshOnboardingDialog,
} from "./sshOnboardingMachine";

const SAMPLE_ED25519_BODY = "AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialForUnitTesting1234";

describe("sshKeyValidation", () => {
  it("detects PEM, PuTTY, SSH2, and raw OpenSSH base64 private keys", () => {
    expect(isLikelyPrivateKey("-----BEGIN OPENSSH PRIVATE KEY-----\nabc")).toBe(true);
    expect(isLikelyPrivateKey("-----END RSA PRIVATE KEY-----")).toBe(true);
    expect(isLikelyPrivateKey("-----BEGIN EC PRIVATE KEY-----")).toBe(true);
    expect(isLikelyPrivateKey("---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----")).toBe(true);
    expect(isLikelyPrivateKey("PuTTY-User-Key-File-3: ssh-ed25519")).toBe(true);
    expect(isLikelyPrivateKey("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=")).toBe(true);
    expect(isLikelyPrivateKey("b3BlbnNzaC\n1rZXktdjEAAAA")).toBe(true);
    expect(isLikelyPrivateKey(`ssh-ed25519 ${SAMPLE_ED25519_BODY} alice@laptop`)).toBe(false);
  });

  it("parses single-line and terminal-wrapped public keys while rejecting invalid inputs", () => {
    const wrapped = `ssh-ed25519 ${SAMPLE_ED25519_BODY.slice(0, 20)}\n${SAMPLE_ED25519_BODY.slice(20)} alice@laptop`;
    const parsed = parsePastedPublicKey(wrapped);
    expect(parsed).toEqual({
      kind: "ok",
      keyType: "ssh-ed25519",
      body: SAMPLE_ED25519_BODY,
      comment: "alice@laptop",
      canonicalWithComment: `ssh-ed25519 ${SAMPLE_ED25519_BODY} alice@laptop`,
    });

    const noComment = parsePastedPublicKey(`ssh-ed25519 ${SAMPLE_ED25519_BODY}`);
    expect(noComment.kind === "ok" && noComment.comment).toBeNull();

    expect(parsePastedPublicKey("   ")).toEqual({ kind: "empty" });
    expect(parsePastedPublicKey("-----BEGIN OPENSSH PRIVATE KEY-----")).toEqual({
      kind: "private-key",
    });
    expect(parsePastedPublicKey("not-a-key AAAA")).toEqual({ kind: "invalid-prefix" });
    expect(
      parsePastedPublicKey(
        `ssh-ed25519 ${SAMPLE_ED25519_BODY}\nssh-ed25519 ${SAMPLE_ED25519_BODY}`,
      ),
    ).toEqual({ kind: "multiple-keys" });
    expect(parsePastedPublicKey("ssh-ed25519 short")).toEqual({ kind: "invalid-body" });
  });

  it("normalizes GitHub usernames and profile URLs", () => {
    expect(parseGitHubUsernameInput("@alice")).toEqual({ kind: "ok", username: "alice" });
    expect(parseGitHubUsernameInput("https://github.com/alice/")).toEqual({
      kind: "ok",
      username: "alice",
    });
    expect(parseGitHubUsernameInput("github.com/alice.keys")).toEqual({
      kind: "ok",
      username: "alice",
    });
    expect(parseGitHubUsernameInput("https://github.com/alice/repo")).toEqual({ kind: "invalid" });
    expect(parseGitHubUsernameInput("bad_user")).toEqual({ kind: "invalid" });
    expect(parseGitHubUsernameInput("  ")).toEqual({ kind: "empty" });
  });
});

describe("sshOnboardingMachine", () => {
  it("transitions cleanly across closed, choose, confirm-device, add-key, and manage states", () => {
    let state = reduceSshOnboardingDialog(CLOSED_SSH_DIALOG_STATE, {
      type: "open-choose",
      editorId: "cursor",
    });
    expect(state).toEqual({ kind: "choose", editorId: "cursor" });

    state = reduceSshOnboardingDialog(state, {
      type: "open-confirm-device",
      editorId: "cursor",
    });
    expect(state).toEqual({ kind: "confirm-device", editorId: "cursor" });

    state = reduceSshOnboardingDialog(state, {
      type: "open-add-key",
      editorId: "cursor",
      defaultOs: "unix",
    });
    expect(state.kind).toBe("add-key");
    if (state.kind !== "add-key") throw new Error("expected add-key");
    expect(isKeyFormSubmitDisabled(state.form)).toBe(true);

    // GitHub no-key error clears on edit and jumps to manual tab with command box on top.
    state = reduceSshOnboardingDialog(state, { type: "set-github-input", value: "nokey" });
    state = reduceSshOnboardingDialog(state, {
      type: "submit-error",
      errorMsg: "",
      noKeyUser: "nokey",
    });
    if (state.kind !== "add-key") throw new Error("expected add-key");
    expect(state.form.noKeyUser).toBe("nokey");
    expect(isKeyFormSubmitDisabled(state.form)).toBe(true);

    const edited = reduceSshOnboardingDialog(state, { type: "set-github-input", value: "nokey2" });
    if (edited.kind !== "add-key") throw new Error("expected add-key");
    expect(edited.form.noKeyUser).toBe("");
    expect(edited.form.errorMsg).toBe("");

    const jumped = reduceSshOnboardingDialog(state, { type: "jump-manual" });
    if (jumped.kind !== "add-key") throw new Error("expected add-key");
    expect(jumped.form.tab).toBe("pubkey");
    expect(jumped.form.showCmdHelper).toBe(true);
    expect(jumped.form.cmdHelperOnTop).toBe(true);

    // Live private key interception wipes on tab switch and dialog close.
    const withPrivateKey = reduceSshOnboardingDialog(jumped, {
      type: "set-pubkey-input",
      value: "-----BEGIN OPENSSH PRIVATE KEY-----",
    });
    if (withPrivateKey.kind !== "add-key") throw new Error("expected add-key");
    expect(withPrivateKey.form.privateKeyDetected).toBe(true);
    expect(isKeyFormSubmitDisabled(withPrivateKey.form)).toBe(true);

    const switchedBack = reduceSshOnboardingDialog(withPrivateKey, {
      type: "set-tab",
      tab: "github",
    });
    if (switchedBack.kind !== "add-key") throw new Error("expected add-key");
    expect(switchedBack.form.pubkeyInput).toBe("");
    expect(switchedBack.form.privateKeyDetected).toBe(false);

    const closed = reduceSshOnboardingDialog(withPrivateKey, { type: "close" });
    expect(closed).toEqual(CLOSED_SSH_DIALOG_STATE);
  });

  it("collapses manage add-form when entries exist and expands it when the last key is removed", () => {
    let state = reduceSshOnboardingDialog(CLOSED_SSH_DIALOG_STATE, {
      type: "open-manage",
      hasEntries: true,
      defaultOs: "unix",
    });
    expect(state.kind).toBe("manage");
    if (state.kind !== "manage") throw new Error("expected manage");
    expect(state.showAddForm).toBe(false);

    state = reduceSshOnboardingDialog(state, { type: "ask-remove", id: "key-1" });
    if (state.kind !== "manage") throw new Error("expected manage");
    expect(state.confirmRemoveId).toBe("key-1");

    state = reduceSshOnboardingDialog(state, { type: "remove-done", remainingCount: 0 });
    if (state.kind !== "manage") throw new Error("expected manage");
    expect(state.showAddForm).toBe(true);
    expect(state.confirmRemoveId).toBeNull();
  });
});

describe("web URL resolution", () => {
  it("prefers explicit webEditorUrl, falls back to built-in /vscode/, and builds folder URLs", () => {
    expect(
      resolveWebVscodeBaseUrl({
        webEditorUrl: "https://code.example.com/",
        builtinProxy: { webVscodeAvailable: true, webVscodePath: "/vscode/" },
        httpBaseUrl: "https://host.example.com",
      }),
    ).toBe("https://code.example.com/");

    expect(
      resolveWebVscodeBaseUrl({
        webEditorUrl: null,
        builtinProxy: { webVscodeAvailable: true, webVscodePath: "/vscode/" },
        httpBaseUrl: "https://host.example.com",
      }),
    ).toBe("https://host.example.com/vscode/");

    expect(
      resolveWebVscodeBaseUrl({
        webEditorUrl: null,
        builtinProxy: { webVscodeAvailable: false, webVscodePath: "/vscode/" },
        httpBaseUrl: "https://host.example.com",
      }),
    ).toBeNull();

    const opened: Array<string> = [];
    vi.stubGlobal("window", {
      open: (url: string) => {
        opened.push(url);
        return null;
      },
    });
    try {
      const openUrl = (baseUrl: string, cwd: string | null, isFile = false) => {
        opened.length = 0;
        expect(openWebVscodeTab(baseUrl, cwd, isFile)).toBe(true);
        return opened[0];
      };
      expect(openUrl("https://host.example.com/vscode/", "/home/dev/my project")).toBe(
        "https://host.example.com/vscode/?folder=%2Fhome%2Fdev%2Fmy%20project",
      );
      expect(openUrl("https://code.example.com/?tkn=1", "/work")).toBe(
        "https://code.example.com/?tkn=1&folder=%2Fwork",
      );
      expect(
        openUrl("https://host.example.com/vscode/", "/home/dev/my project/src/main.ts", true),
      ).toBe("https://host.example.com/vscode/?folder=%2Fhome%2Fdev%2Fmy%20project%2Fsrc");
      expect(openUrl("https://host.example.com/vscode/", "/main.ts", true)).toBe(
        "https://host.example.com/vscode/?folder=%2F",
      );
      expect(openUrl("https://host.example.com/vscode/", "C:\\work\\project\\main.ts", true)).toBe(
        "https://host.example.com/vscode/?folder=C%3A%5Cwork%5Cproject",
      );
      expect(openUrl("https://host.example.com/vscode/", "C:\\main.ts", true)).toBe(
        "https://host.example.com/vscode/?folder=C%3A%5C",
      );
      expect(openUrl("https://host.example.com/vscode/", "/C:/main.ts", true)).toBe(
        "https://host.example.com/vscode/?folder=%2FC%3A%2F",
      );
      expect(openUrl("https://host.example.com/vscode/", "/C:/work/main.ts", true)).toBe(
        "https://host.example.com/vscode/?folder=%2FC%3A%2Fwork",
      );
      expect(
        openUrl("https://host.example.com/vscode/", "\\\\server\\share\\src\\main.ts", true),
      ).toBe("https://host.example.com/vscode/?folder=%5C%5Cserver%5Cshare%5Csrc");
      expect(openUrl("https://host.example.com/vscode/", "\\\\server\\share", true)).toBe(
        "https://host.example.com/vscode/",
      );
      expect(openUrl("https://host.example.com/vscode/", "main.ts", true)).toBe(
        "https://host.example.com/vscode/",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
