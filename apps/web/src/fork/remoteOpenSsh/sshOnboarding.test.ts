import { describe, expect, it } from "vite-plus/test";

import { buildWebVscodeFolderUrl, resolveWebVscodeBaseUrl } from "./sshIdentityClient";
import {
  SSH_KEY_COMMANDS,
  isLikelyPrivateKey,
  parseGitHubUsernameInput,
  parsePastedPublicKey,
} from "./sshKeyValidation";
import {
  editorDownloadUrl,
  formatDesktopEditorDisplayName,
  getSshOnboardingCopy,
  resolveSshUiLocale,
} from "./sshOnboardingCopy";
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
      canonical: `ssh-ed25519 ${SAMPLE_ED25519_BODY}`,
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

  it("provides safe cross-OS commands creating ~/.ssh and avoiding PowerShell -N quoting trap", () => {
    expect(SSH_KEY_COMMANDS.unix).toContain("mkdir -p ~/.ssh && chmod 700 ~/.ssh");
    expect(SSH_KEY_COMMANDS.unix).toContain('ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""');
    expect(SSH_KEY_COMMANDS.windows).toContain('New-Item -ItemType Directory -Force "$HOME\\.ssh"');
    expect(SSH_KEY_COMMANDS.windows).not.toMatch(/\s-N\b/);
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

describe("sshOnboardingCopy and web URL resolution", () => {
  it("switches EN/ZH copy by active locale and keeps unmarked desktop names vs marked web name", () => {
    expect(resolveSshUiLocale("zh-CN")).toBe("zh");
    expect(resolveSshUiLocale("zh")).toBe("zh");
    expect(resolveSshUiLocale("en-US")).toBe("en");
    expect(resolveSshUiLocale("ja")).toBe("en");

    expect(formatDesktopEditorDisplayName("vscode")).toBe("VSCode");
    expect(formatDesktopEditorDisplayName("cursor")).toBe("Cursor");
    expect(editorDownloadUrl("vscode")).toBe("https://code.visualstudio.com/download");

    const en = getSshOnboardingCopy("en");
    const zh = getSshOnboardingCopy("zh-CN");
    expect(en.webEditorName).toBe("VSCode Web");
    expect(zh.webEditorName).toBe("VSCode 网页版");
    expect(en.chooseTitle("Cursor")).toBe("Is Cursor installed on this computer?");
    expect(zh.chooseTitle("VSCode")).toBe("这台电脑装了 VSCode 吗？");
    expect(en.launchHintTitle("VSCode")).toBe("Opening VSCode");
    expect(zh.launchHintTitle("VSCode")).toBe("正在打开 VSCode");
    expect(en.dismissLaunchHint).toBe("Dismiss");
    expect(zh.dismissLaunchHint).toBe("关闭");
  });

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

    expect(
      buildWebVscodeFolderUrl("https://host.example.com/vscode/", "/home/dev/my project"),
    ).toBe("https://host.example.com/vscode/?folder=%2Fhome%2Fdev%2Fmy%20project");
    expect(buildWebVscodeFolderUrl("https://code.example.com/?tkn=1", "/work")).toBe(
      "https://code.example.com/?tkn=1&folder=%2Fwork",
    );
    expect(
      buildWebVscodeFolderUrl(
        "https://host.example.com/vscode/",
        "/home/dev/my project/src/main.ts",
        true,
      ),
    ).toBe("https://host.example.com/vscode/?folder=%2Fhome%2Fdev%2Fmy%20project%2Fsrc");
    expect(buildWebVscodeFolderUrl("https://host.example.com/vscode/", "/main.ts", true)).toBe(
      "https://host.example.com/vscode/?folder=%2F",
    );
    expect(
      buildWebVscodeFolderUrl(
        "https://host.example.com/vscode/",
        "C:\\work\\project\\main.ts",
        true,
      ),
    ).toBe("https://host.example.com/vscode/?folder=C%3A%5Cwork%5Cproject");
    expect(buildWebVscodeFolderUrl("https://host.example.com/vscode/", "C:\\main.ts", true)).toBe(
      "https://host.example.com/vscode/?folder=C%3A%5C",
    );
    expect(buildWebVscodeFolderUrl("https://host.example.com/vscode/", "/C:/main.ts", true)).toBe(
      "https://host.example.com/vscode/?folder=%2FC%3A%2F",
    );
    expect(buildWebVscodeFolderUrl("https://host.example.com/vscode/", "main.ts", true)).toBe(
      "https://host.example.com/vscode/",
    );
  });
});
