export type HelperOs = "unix" | "windows";

export const SSH_KEY_COMMANDS: Readonly<Record<HelperOs, string>> = {
  unix: [
    "mkdir -p ~/.ssh && chmod 700 ~/.ssh",
    '[ -f ~/.ssh/id_ed25519.pub ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""',
    "cat ~/.ssh/id_ed25519.pub",
  ].join("\n"),
  windows: [
    'New-Item -ItemType Directory -Force "$HOME\\.ssh" | Out-Null',
    'if (!(Test-Path "$HOME\\.ssh\\id_ed25519.pub")) { ssh-keygen -t ed25519 -f "$HOME\\.ssh\\id_ed25519" }',
    'Get-Content "$HOME\\.ssh\\id_ed25519.pub"',
  ].join("\n"),
};

const PEM_PRIVATE_KEY_RE = /-----\s*(?:BEGIN|END)\s+[A-Z0-9\s-]*PRIVATE\s+KEY[A-Z0-9\s-]*-----/i;
const SSH2_PRIVATE_KEY_RE = /----\s*(?:BEGIN|END)\s+SSH2\s+(?:ENCRYPTED\s+)?PRIVATE\s+KEY\s*----/i;
const PUTTY_PRIVATE_KEY_RE =
  /PuTTY-User-Key-File|^\s*(?:Private-Lines|Private-MAC|Private-Hash):/im;
const OPENSSH_RAW_PRIVATE_KEY_B64_RE = /b3BlbnNzaC1rZXktdjE/i;

const PUBKEY_PREFIX_RE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;

const GITHUB_USERNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export function isLikelyPrivateKey(text: string): boolean {
  if (
    PEM_PRIVATE_KEY_RE.test(text) ||
    SSH2_PRIVATE_KEY_RE.test(text) ||
    PUTTY_PRIVATE_KEY_RE.test(text)
  ) {
    return true;
  }
  const compact = text.replace(/\s+/g, "");
  return OPENSSH_RAW_PRIVATE_KEY_B64_RE.test(compact);
}

export type ParsedGitHubUsername =
  | { readonly kind: "ok"; readonly username: string }
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" };

export function parseGitHubUsernameInput(raw: string): ParsedGitHubUsername {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }
  let candidate = trimmed
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/^(?:www\.)?github\.com\//i, "")
    .replace(/^@/, "")
    .replace(/\/+$/, "")
    .replace(/\.keys$/i, "");

  if (candidate.includes("/") || candidate.includes("?") || candidate.includes("#")) {
    return { kind: "invalid" };
  }
  candidate = candidate.trim();
  if (!GITHUB_USERNAME_RE.test(candidate)) {
    return { kind: "invalid" };
  }
  return { kind: "ok", username: candidate };
}

export type ParsedPublicKeyInput =
  | {
      readonly kind: "ok";
      readonly keyType: string;
      readonly body: string;
      readonly comment: string | null;
      readonly canonical: string;
      readonly canonicalWithComment: string;
    }
  | { readonly kind: "empty" }
  | { readonly kind: "private-key" }
  | { readonly kind: "invalid-prefix" }
  | { readonly kind: "multiple-keys" }
  | { readonly kind: "invalid-body" };

/** Parses a pasted OpenSSH public key, joining accidental terminal line wraps inside the base64 blob. */
export function parsePastedPublicKey(raw: string): ParsedPublicKeyInput {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }
  if (isLikelyPrivateKey(trimmed)) {
    return { kind: "private-key" };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) {
    return { kind: "empty" };
  }

  const firstTokens = firstLine.split(/\s+/);
  const keyType = firstTokens[0] ?? "";
  if (!PUBKEY_PREFIX_RE.test(keyType)) {
    return { kind: "invalid-prefix" };
  }

  let rest = firstTokens.slice(1).join(" ");
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const firstTokenOfLine = line.split(/\s+/)[0] ?? "";
    if (PUBKEY_PREFIX_RE.test(firstTokenOfLine)) {
      return { kind: "multiple-keys" };
    }
    if (!rest.includes(" ") && /^[A-Za-z0-9+/=]+(?:\s+.*)?$/.test(line)) {
      rest += line;
    } else {
      rest += ` ${line}`;
    }
  }

  const parts = rest.trim().split(/\s+/);
  const body = parts[0] ?? "";
  if (!/^[A-Za-z0-9+/=]{24,}$/.test(body)) {
    return { kind: "invalid-body" };
  }

  const rawComment = parts.slice(1).join(" ").trim();
  const comment = rawComment.length > 0 ? rawComment : null;
  const canonical = `${keyType} ${body}`;
  return {
    kind: "ok",
    keyType,
    body,
    comment,
    canonical,
    canonicalWithComment: comment !== null ? `${canonical} ${comment}` : canonical,
  };
}

export function detectDefaultHelperOs(platform: string = navigator.platform): HelperOs {
  return /win/i.test(platform) ? "windows" : "unix";
}
