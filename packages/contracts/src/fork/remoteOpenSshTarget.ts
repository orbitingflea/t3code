export interface ParsedRemoteOpenSshTarget {
  readonly host: string;
  readonly username?: string;
  readonly port?: number;
}

type RemoteOpenSshPortParseResult =
  | { readonly _tag: "empty" }
  | { readonly _tag: "ok"; readonly port: number | undefined }
  | { readonly _tag: "invalid"; readonly reason: string };

type RemoteOpenSshTargetParseResult =
  | { readonly _tag: "empty" }
  | { readonly _tag: "ok"; readonly target: ParsedRemoteOpenSshTarget }
  | { readonly _tag: "invalid"; readonly reason: string };

const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const FORBIDDEN_PATH_OR_URL_CHAR = /[\\/?#]/;
const POSITIVE_PORT_DIGITS = /^[1-9]\d*$/;
const DEFAULT_SSH_PORT = 22;

/** Returns the port when it is a valid non-default SSH port (1..65535, omitting 22). */
export function normalizeRemoteOpenSshPort(port: number | undefined): number | undefined {
  if (
    port === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    port === DEFAULT_SSH_PORT
  ) {
    return undefined;
  }
  return port;
}

/** Parses an optional SSH port string (`1..65535`), normalizing port 22 to `undefined`. */
export function parseRemoteOpenSshPort(raw: string): RemoteOpenSshPortParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { _tag: "empty" };
  }
  if (!POSITIVE_PORT_DIGITS.test(trimmed)) {
    return { _tag: "invalid", reason: "SSH port must be a whole number between 1 and 65535." };
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { _tag: "invalid", reason: "SSH port must be a whole number between 1 and 65535." };
  }
  return { _tag: "ok", port: parsed === DEFAULT_SSH_PORT ? undefined : parsed };
}

/**
 * Parses an SSH host alias, `host:port`, or `user@host[:port]` target for remote editor links.
 * Normalizes default port 22 to omitted so standard connections keep plain SSH authorities.
 */
export function parseRemoteOpenSshTarget(raw: string): RemoteOpenSshTargetParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { _tag: "empty" };
  }

  const withoutScheme = trimmed.replace(/^ssh:\/\//i, "");
  if (withoutScheme.length === 0) {
    return { _tag: "invalid", reason: "Enter an SSH host alias, host:port, or user@host[:port]." };
  }

  if (WHITESPACE_OR_CONTROL.test(withoutScheme)) {
    return { _tag: "invalid", reason: "SSH target cannot contain spaces or control characters." };
  }

  if (FORBIDDEN_PATH_OR_URL_CHAR.test(withoutScheme)) {
    return {
      _tag: "invalid",
      reason: "Enter only an SSH host or user@host[:port] without paths or query strings.",
    };
  }

  const atIndex = withoutScheme.lastIndexOf("@");
  const username = atIndex === -1 ? undefined : withoutScheme.slice(0, atIndex);
  const hostAndPort = atIndex === -1 ? withoutScheme : withoutScheme.slice(atIndex + 1);

  if (username !== undefined) {
    if (username.length === 0 || hostAndPort.length === 0) {
      return {
        _tag: "invalid",
        reason: "Enter an SSH host alias, host:port, or user@host[:port].",
      };
    }
    if (username.startsWith("-")) {
      return { _tag: "invalid", reason: "SSH username cannot start with '-'." };
    }
    if (username.includes("@") || username.includes(":")) {
      return { _tag: "invalid", reason: "SSH username contains an unsupported character." };
    }
  }

  if (hostAndPort.includes("[") || hostAndPort.includes("]")) {
    return {
      _tag: "invalid",
      reason: "Put bracketed addresses in ~/.ssh/config and enter the Host alias.",
    };
  }

  const colonIndex = hostAndPort.indexOf(":");
  let host = hostAndPort;
  let port: number | undefined;
  if (colonIndex !== -1) {
    if (hostAndPort.indexOf(":", colonIndex + 1) !== -1) {
      return {
        _tag: "invalid",
        reason: "Enter a single :port (1-65535), or put complex addresses in ~/.ssh/config.",
      };
    }
    host = hostAndPort.slice(0, colonIndex);
    const rawPort = hostAndPort.slice(colonIndex + 1);
    if (host.length === 0) {
      return { _tag: "invalid", reason: "Enter an SSH host before :port." };
    }
    const parsedPort = parseRemoteOpenSshPort(rawPort);
    if (parsedPort._tag !== "ok") {
      return {
        _tag: "invalid",
        reason:
          parsedPort._tag === "invalid"
            ? parsedPort.reason
            : "SSH port must be a whole number between 1 and 65535.",
      };
    }
    port = parsedPort.port;
  }

  if (host.startsWith("-")) {
    return { _tag: "invalid", reason: "SSH host cannot start with '-'." };
  }

  return {
    _tag: "ok",
    target: {
      host,
      ...(username === undefined ? {} : { username }),
      ...(port === undefined ? {} : { port }),
    },
  };
}

export function formatRemoteOpenSshTarget(target: ParsedRemoteOpenSshTarget): string {
  const port = normalizeRemoteOpenSshPort(target.port);
  const hostWithPort = port === undefined ? target.host : `${target.host}:${port}`;
  return target.username === undefined ? hostWithPort : `${target.username}@${hostWithPort}`;
}

export function buildCustomPortRemoteOpenUrl(input: {
  readonly editor: string;
  readonly scheme: string;
  readonly jetbrainsProductCode?: string | undefined;
  readonly host: string;
  readonly username?: string | undefined;
  readonly port?: number | undefined;
  readonly absolutePath: string;
  readonly isFile?: boolean | undefined;
}): string | undefined {
  const port = normalizeRemoteOpenSshPort(input.port);
  if (port === undefined) {
    return undefined;
  }
  if (input.jetbrainsProductCode !== undefined) {
    const params = new URLSearchParams({
      h: input.host,
      launchIde: "true",
      ideHint: input.jetbrainsProductCode,
      projectHint: input.absolutePath.replaceAll("\\", "/"),
    });
    if (input.username !== undefined) {
      params.set("u", input.username);
    }
    params.set("p", String(port));
    return `${input.scheme}://gateway/ssh/environment?${params.toString()}`;
  }
  const posixPath = input.absolutePath.replaceAll("\\", "/");
  const rootedPath = posixPath.startsWith("/") ? posixPath : `/${posixPath}`;
  if (input.editor === "zed") {
    const zedPath = /^[Cc]:[\\/]/.test(input.absolutePath) ? rootedPath.slice(3) : rootedPath;
    const encodedZedPath = zedPath.split("/").map(encodeURIComponent).join("/");
    const zedHost = `${encodeURIComponent(input.host)}:${port}`;
    const zedDestination =
      input.username === undefined ? zedHost : `${encodeURIComponent(input.username)}@${zedHost}`;
    return `${input.scheme}://ssh/${zedDestination}${encodedZedPath}`;
  }
  const encodedPath = rootedPath.split("/").map(encodeURIComponent).join("/");
  const destination = Array.from(
    new TextEncoder().encode(JSON.stringify({ hostName: input.host, user: input.username, port })),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${input.scheme}://vscode-remote/ssh-remote+${encodeURIComponent(destination)}${encodedPath}${input.isFile ? ":1:1" : "?windowId=_blank"}`;
}
