import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isTrustedLoopbackPeer } from "../unsafeNoAuth.ts";

const AUTHORIZED_KEYS_PATH_ENV = "T3CODE_SSH_AUTHORIZED_KEYS_PATH";
const AUTH_EMAIL_HEADER_ENV = "T3CODE_SSH_AUTH_EMAIL_HEADER";
const WEB_VSCODE_URL_ENV = "T3CODE_WEB_VSCODE_URL";

const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const EMAIL =
  /^(?=.{1,254}$)[^\s@<>(),;:"\\[\]\u0000-\u001f\u007f]+@[^\s@<>(),;:"\\[\]\u0000-\u001f\u007f]+$/;

export interface SshIdentitiesConfig {
  readonly authorizedKeysPath: string;
  readonly authEmailHeader: string;
  readonly webEditorUrl: string | null;
}

export interface ResolvedSshOwner {
  readonly ownerKey: string;
  readonly ownerEmail: string | null;
}

/** Accepts a path on this server or an HTTP address. */
const isWebEditorUrl = (value: string) =>
  /^\/(?!\/)/.test(value) || (/^https?:\/\//i.test(value) && URL.canParse(value));

export const readSshIdentitiesConfig = Effect.fn("ForkSshIdentitiesConfig.read")(function* () {
  const env = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;

  const readValid = Effect.fnUntraced(function* (
    name: string,
    isValid: (value: string) => boolean,
  ) {
    const value = env[name]?.trim();
    if (!value) return null;
    if (isValid(value)) return value;
    yield* Effect.logWarning(`Ignoring invalid ${name}.`);
    return null;
  });

  const authorizedKeysPath = env[AUTHORIZED_KEYS_PATH_ENV]?.trim() || "~/.ssh/authorized_keys";
  const authEmailHeader = yield* readValid(AUTH_EMAIL_HEADER_ENV, (value) =>
    HTTP_HEADER_NAME.test(value.toLowerCase()),
  );
  return {
    authorizedKeysPath: path.resolve(expandHomePath(authorizedKeysPath, homeDirectory)),
    authEmailHeader: authEmailHeader?.toLowerCase() ?? "x-auth-email",
    webEditorUrl: yield* readValid(WEB_VSCODE_URL_ENV, isWebEditorUrl),
  } satisfies SshIdentitiesConfig;
});

/** Only a local reverse proxy may name the user; every other caller shares the local owner. */
export function resolveOwnerFromRequest(
  request: HttpServerRequest.HttpServerRequest,
  authEmailHeader: string,
): ResolvedSshOwner {
  const email = request.headers[authEmailHeader]?.trim().toLowerCase() ?? "";
  return isTrustedLoopbackPeer(request) && EMAIL.test(email)
    ? { ownerKey: `email:${email}`, ownerEmail: email }
    : { ownerKey: "local", ownerEmail: null };
}
