import type { EditorId } from "@t3tools/contracts";
import { useLocale } from "gt-react";

import { editorLabelForPlatform } from "~/editorLabels";
import { getActiveLocale } from "~/i18n/messages";

export type SshUiLocale = "en" | "zh";

export function resolveSshUiLocale(locale: string | null | undefined): SshUiLocale {
  return locale?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function formatDesktopEditorDisplayName(
  editorId: EditorId,
  platform: string = typeof navigator !== "undefined" ? navigator.platform : "",
): string {
  if (editorId === "vscode") return "VSCode";
  return editorLabelForPlatform(editorId, platform);
}

const EDITOR_DOWNLOAD_URLS: Partial<Readonly<Record<EditorId, string>>> = {
  vscode: "https://code.visualstudio.com/download",
  "vscode-insiders": "https://code.visualstudio.com/insiders/",
  cursor: "https://cursor.com/downloads",
  vscodium: "https://vscodium.com/",
  zed: "https://zed.dev/download",
};

export function editorDownloadUrl(editorId: EditorId): string | null {
  return EDITOR_DOWNLOAD_URLS[editorId] ?? null;
}

export function isVsCodeFamilyEditor(editorId: EditorId): boolean {
  return (
    editorId === "vscode" ||
    editorId === "vscode-insiders" ||
    editorId === "cursor" ||
    editorId === "vscodium"
  );
}

export interface SshOnboardingCopy {
  readonly webEditorName: string;
  readonly openInWebEditor: string;
  readonly useWebEditor: string;
  readonly manageKeysMenuItem: string;
  readonly manageKeysTitle: string;
  readonly manageKeysAction: string;
  readonly checkKeys: string;
  readonly configureSshHostMenuItem: string;
  readonly sshHostMenuPrefix: string;
  readonly settingsSection: string;
  readonly settingsHostTitle: string;
  readonly settingsHostDescription: string;
  readonly settingsHostPlaceholder: string;
  readonly settingsHostReset: string;
  readonly settingsKeysTitle: string;
  readonly settingsKeysDescription: string;
  readonly settingsKeysButton: string;
  readonly settingsLocalStatus: string;
  readonly settingsServerDefaultStatus: (target: string, source: string) => string;
  readonly settingsNoServerDefaultStatus: string;
  readonly chooseTitle: (editorName: string) => string;
  readonly chooseDescription: string;
  readonly chooseDesktopTitle: (editorName: string) => string;
  readonly chooseDesktopSub: string;
  readonly chooseWebTitle: string;
  readonly chooseWebSub: string;
  readonly downloadEditor: (editorName: string) => string;
  readonly confirmDeviceTitle: string;
  readonly confirmDeviceDescription: string;
  readonly confirmDeviceAddKey: string;
  readonly confirmDeviceProceed: (editorName: string) => string;
  readonly addKeyTitle: string;
  readonly addKeyDescription: string;
  readonly tabGitHub: string;
  readonly tabPublicKey: string;
  readonly tabListLabel: string;
  readonly githubUsernameLabel: string;
  readonly githubUsernameHelp: string;
  readonly pubkeyLabel: string;
  readonly pubkeyHelp: string;
  readonly privateKeyAlert: string;
  readonly clearButton: string;
  readonly githubNoKeysNotice: (username: string) => string;
  readonly cmdHelperToggle: string;
  readonly cmdHelperOsTabsLabel: string;
  readonly cmdOsUnix: string;
  readonly cmdOsWindows: string;
  readonly copyButton: string;
  readonly copiedButton: string;
  readonly cmdUnixNote: string;
  readonly cmdWindowsNote: string;
  readonly saveAndOpen: string;
  readonly fetchingKeys: string;
  readonly savingKey: string;
  readonly addButton: string;
  readonly cancelButton: string;
  readonly addPublicKeyButton: string;
  readonly manageSavedUnderEmail: (email: string) => string;
  readonly manageSavedOnHost: string;
  readonly manageEmpty: string;
  readonly manageLoadError: string;
  readonly retryButton: string;
  readonly removeButton: string;
  readonly confirmRemoveButton: string;
  readonly unnamedPublicKey: string;
  readonly githubKeyCountDetail: (count: number) => string;
  readonly errGithubEmpty: string;
  readonly errGithubInvalid: string;
  readonly errGithubDuplicate: (username: string) => string;
  readonly errGithubNotFound: (username: string) => string;
  readonly errGithubNetwork: string;
  readonly errPubkeyEmpty: string;
  readonly errPubkeyInvalidPrefix: string;
  readonly errPubkeyMultiple: string;
  readonly errPubkeyInvalidBody: string;
  readonly errPubkeyDuplicate: string;
  readonly errGenericRequest: string;
  readonly toastTitle: (editorName: string) => string;
  readonly toastFirstSteps: (editorName: string, vsCodeFamily: boolean) => readonly string[];
  readonly toastRepeatBodyWithWeb: string;
  readonly toastRepeatBodyDesktopOnly: string;
}

const EN_COPY: SshOnboardingCopy = {
  webEditorName: "VSCode Web",
  openInWebEditor: "Open in VSCode Web",
  useWebEditor: "Use VSCode Web",
  manageKeysMenuItem: "Manage SSH keys…",
  manageKeysTitle: "SSH public keys",
  manageKeysAction: "Manage SSH keys",
  checkKeys: "Check keys",
  configureSshHostMenuItem: "Configure SSH host…",
  sshHostMenuPrefix: "SSH host:",
  settingsSection: "Open in editor (SSH)",
  settingsHostTitle: "SSH host override",
  settingsHostDescription:
    "SSH host, user@host:port, or ~/.ssh/config alias used by Open in VS Code in this browser. Stored only on this device.",
  settingsHostPlaceholder: "alias or user@host:port",
  settingsHostReset: "Clear SSH host override",
  settingsKeysTitle: "SSH public keys",
  settingsKeysDescription:
    "Manage SSH public keys authorized to connect to this environment from desktop editors.",
  settingsKeysButton: "Manage SSH keys",
  settingsLocalStatus: "Currently opens locally on this machine without SSH.",
  settingsServerDefaultStatus: (target, source) => `Server default: ${target} (${source}).`,
  settingsNoServerDefaultStatus:
    "Server default: none. Set a host, user@host:port, or alias here, or run fork/scripts/setup-vscode-remote-ssh.sh locally.",
  chooseTitle: (editorName) => `Is ${editorName} installed on this computer?`,
  chooseDescription:
    "Your choice is saved on this computer. You can switch anytime from the dropdown menu.",
  chooseDesktopTitle: (editorName) => `Yes, open in ${editorName}`,
  chooseDesktopSub: "First use on this computer requires SSH key verification.",
  chooseWebTitle: "No, use VSCode Web",
  chooseWebSub: "Opens in a new browser tab.",
  downloadEditor: (editorName) => `Download ${editorName}`,
  confirmDeviceTitle: "Is this computer's public key already in this list?",
  confirmDeviceDescription:
    "Your account already has these SSH public keys. If this is a new computer, add this computer's public key first.",
  confirmDeviceAddKey: "Add key for this computer",
  confirmDeviceProceed: (editorName) => `Already included, open ${editorName}`,
  addKeyTitle: "Add SSH public key",
  addKeyDescription:
    "The server verifies this computer with an SSH public key. You only need to add each computer once.",
  tabGitHub: "Import from GitHub",
  tabPublicKey: "Paste public key",
  tabListLabel: "SSH public key source",
  githubUsernameLabel: "GitHub username",
  githubUsernameHelp:
    "This computer's SSH public key must already be linked to that GitHub account.",
  pubkeyLabel: "SSH public key",
  pubkeyHelp: "Paste the public key from your .pub file, never a private key.",
  privateKeyAlert:
    "This is a private key. Keep it on your computer and never upload it. Clear it and paste a public key (.pub) starting with ssh-.",
  clearButton: "Clear",
  githubNoKeysNotice: (username) => `GitHub account @${username} has no saved SSH public keys.`,
  cmdHelperToggle: "How to get this computer's public key",
  cmdHelperOsTabsLabel: "Operating system commands",
  cmdOsUnix: "macOS / Linux",
  cmdOsWindows: "Windows (PowerShell)",
  copyButton: "Copy",
  copiedButton: "Copied",
  cmdUnixNote: "Run this in Terminal, then paste the ssh-ed25519 line into the field.",
  cmdWindowsNote:
    "Run this in PowerShell (press Enter to skip the passphrase prompt), then paste the ssh-ed25519 line into the field.",
  saveAndOpen: "Save and open",
  fetchingKeys: "Fetching keys…",
  savingKey: "Saving…",
  addButton: "Add",
  cancelButton: "Cancel",
  addPublicKeyButton: "Add public key",
  manageSavedUnderEmail: (email) => `Saved under ${email}.`,
  manageSavedOnHost: "Saved to this environment's SSH authorized keys.",
  manageEmpty: "No SSH public keys saved yet.",
  manageLoadError: "Could not load SSH public keys.",
  retryButton: "Retry",
  removeButton: "Remove",
  confirmRemoveButton: "Confirm remove",
  unnamedPublicKey: "Unnamed public key",
  githubKeyCountDetail: (count) =>
    `${count} SSH ${count === 1 ? "public key" : "public keys"} imported`,
  errGithubEmpty: "Enter a GitHub username.",
  errGithubInvalid: "GitHub usernames can only contain letters, numbers, and hyphens.",
  errGithubDuplicate: (username) => `GitHub account @${username} is already in the list.`,
  errGithubNotFound: (username) => `GitHub user @${username} was not found.`,
  errGithubNetwork: "Could not reach GitHub. Retry or paste your public key instead.",
  errPubkeyEmpty: "Paste an SSH public key.",
  errPubkeyInvalidPrefix:
    "Invalid public key format. Paste a full line starting with ssh-ed25519, ssh-rsa, or ecdsa-.",
  errPubkeyMultiple: "Add one public key at a time. Paste a single line.",
  errPubkeyInvalidBody:
    "The public key is incomplete or has extra characters. Copy the full line from your .pub file.",
  errPubkeyDuplicate: "This SSH public key is already in the list.",
  errGenericRequest: "Request failed. Try again.",
  toastTitle: (editorName) => `Opening ${editorName}`,
  toastFirstSteps: (editorName, vsCodeFamily) => [
    "When your browser asks to open the link, choose Open or Allow.",
    vsCodeFamily
      ? `If ${editorName} prompts on first connection, choose Install Remote-SSH, Continue, and Linux.`
      : `If ${editorName} prompts on first connection, accept the host fingerprint to continue.`,
    "If nothing opens or it asks for a password, this computer's public key is usually not active yet.",
  ],
  toastRepeatBodyWithWeb:
    "If nothing opens or it asks for a password, switch to VSCode Web or check this computer's public key.",
  toastRepeatBodyDesktopOnly:
    "If nothing opens or it asks for a password, check this computer's public key.",
};

const ZH_COPY: SshOnboardingCopy = {
  webEditorName: "VSCode 网页版",
  openInWebEditor: "用 VSCode 网页版打开",
  useWebEditor: "改用 VSCode 网页版",
  manageKeysMenuItem: "SSH 公钥设置",
  manageKeysTitle: "SSH 公钥设置",
  manageKeysAction: "SSH 公钥设置",
  checkKeys: "检查公钥",
  configureSshHostMenuItem: "配置 SSH 主机…",
  sshHostMenuPrefix: "SSH 主机：",
  settingsSection: "用编辑器打开 (SSH)",
  settingsHostTitle: "SSH 主机覆盖",
  settingsHostDescription:
    "此浏览器通过 SSH 打开编辑器时使用的主机、user@host:port 或 ~/.ssh/config 别名。仅保存在当前设备。",
  settingsHostPlaceholder: "别名或 user@host:port",
  settingsHostReset: "清除 SSH 主机覆盖",
  settingsKeysTitle: "SSH 公钥",
  settingsKeysDescription: "管理允许桌面编辑器通过 SSH 连接到此环境的公钥。",
  settingsKeysButton: "管理 SSH 公钥",
  settingsLocalStatus: "当前在本机直接打开，不经过 SSH。",
  settingsServerDefaultStatus: (target, source) => `服务器默认：${target}（${source}）。`,
  settingsNoServerDefaultStatus:
    "服务器默认：无。请在此填写主机、user@host:port 或别名，或在本地运行 fork/scripts/setup-vscode-remote-ssh.sh。",
  chooseTitle: (editorName) => `这台电脑装了 ${editorName} 吗？`,
  chooseDescription: "选择后会自动记住，之后可在下拉菜单里切换。",
  chooseDesktopTitle: (editorName) => `装了，用 ${editorName} 打开`,
  chooseDesktopSub: "首次在这台电脑使用需要验证身份。",
  chooseWebTitle: "没装，用 VSCode 网页版",
  chooseWebSub: "在浏览器新标签页里打开。",
  downloadEditor: (editorName) => `下载 ${editorName}`,
  confirmDeviceTitle: "这台电脑已经添加过公钥吗？",
  confirmDeviceDescription:
    "你的账号下已有下面这些 SSH 公钥。如果当前是新电脑，需要把这台电脑的公钥也加进去。",
  confirmDeviceAddKey: "为这台电脑添加公钥",
  confirmDeviceProceed: () => "已包含，直接打开",
  addKeyTitle: "添加 SSH 公钥",
  addKeyDescription: "服务器通过 SSH 公钥验证这台电脑，每台电脑只需添加一次。",
  tabGitHub: "从 GitHub 导入",
  tabPublicKey: "手动粘贴公钥",
  tabListLabel: "SSH 公钥来源",
  githubUsernameLabel: "GitHub 用户名",
  githubUsernameHelp: "这台电脑的 SSH 公钥需要已绑定到该 GitHub 账号。",
  pubkeyLabel: "SSH 公钥",
  pubkeyHelp: "粘贴 .pub 文件中的公钥，不要粘贴私钥。",
  privateKeyAlert:
    "这是私钥，必须留在你的电脑上，请勿上传。清空后改贴以 ssh- 开头的公钥（.pub 文件内容）。",
  clearButton: "清空",
  githubNoKeysNotice: (username) => `GitHub 账号 @${username} 名下没有保存 SSH 公钥。`,
  cmdHelperToggle: "如何获取这台电脑的公钥",
  cmdHelperOsTabsLabel: "系统命令",
  cmdOsUnix: "macOS / Linux",
  cmdOsWindows: "Windows (PowerShell)",
  copyButton: "复制",
  copiedButton: "已复制",
  cmdUnixNote: "在终端运行后，把最后输出的 ssh-ed25519 一行粘贴到输入框。",
  cmdWindowsNote:
    "在 PowerShell 运行（若提示设置密码，直接按回车跳过），再把最后输出的 ssh-ed25519 一行粘贴到输入框。",
  saveAndOpen: "保存并打开",
  fetchingKeys: "正在获取公钥…",
  savingKey: "正在保存…",
  addButton: "添加",
  cancelButton: "取消",
  addPublicKeyButton: "添加公钥",
  manageSavedUnderEmail: (email) => `保存在 ${email} 名下。`,
  manageSavedOnHost: "保存在这台环境的 SSH 授权列表中。",
  manageEmpty: "当前还没有保存 SSH 公钥。",
  manageLoadError: "无法加载 SSH 公钥列表。",
  retryButton: "重试",
  removeButton: "移除",
  confirmRemoveButton: "确认移除",
  unnamedPublicKey: "未命名公钥",
  githubKeyCountDetail: (count) => `已导入该账号下的 ${count} 条 SSH 公钥`,
  errGithubEmpty: "请输入 GitHub 用户名。",
  errGithubInvalid: "GitHub 用户名只能包含字母、数字和连字符。",
  errGithubDuplicate: (username) => `GitHub 账号 @${username} 已在列表中。`,
  errGithubNotFound: (username) => `未找到 GitHub 用户 @${username}。`,
  errGithubNetwork: "无法连接 GitHub，可重试或改用手动粘贴公钥。",
  errPubkeyEmpty: "请粘贴 SSH 公钥。",
  errPubkeyInvalidPrefix: "公钥格式无效。请粘贴以 ssh-ed25519、ssh-rsa 或 ecdsa- 开头的完整一行。",
  errPubkeyMultiple: "一次只能添加一条公钥，请只粘贴一行。",
  errPubkeyInvalidBody: "公钥内容不完整或包含多余字符，请重新复制 .pub 文件中的完整一行。",
  errPubkeyDuplicate: "这条 SSH 公钥已在列表中。",
  errGenericRequest: "请求失败，请稍后重试。",
  toastTitle: (editorName) => `正在打开 ${editorName}`,
  toastFirstSteps: (editorName, vsCodeFamily) => [
    "浏览器询问是否打开链接时，点「打开」或「允许」。",
    vsCodeFamily
      ? `${editorName} 首次连接若弹出提示，依次选「安装 Remote-SSH」「Continue」「Linux」。`
      : `${editorName} 首次连接若提示确认主机指纹，选「Continue」继续连接。`,
    "若未弹出或要求输入密码，通常是这台电脑的公钥未生效。",
  ],
  toastRepeatBodyWithWeb: "如果没有反应或提示输入密码，可切换网页版或检查这台电脑的公钥。",
  toastRepeatBodyDesktopOnly: "如果没有反应或提示输入密码，请检查这台电脑的公钥。",
};

export function getSshOnboardingCopy(locale: string = getActiveLocale()): SshOnboardingCopy {
  return resolveSshUiLocale(locale) === "zh" ? ZH_COPY : EN_COPY;
}

export function useSshOnboardingCopy(): SshOnboardingCopy {
  const locale = useLocale();
  return getSshOnboardingCopy(locale || getActiveLocale());
}
