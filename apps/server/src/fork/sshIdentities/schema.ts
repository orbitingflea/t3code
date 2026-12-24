import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const ALLOWED_SSH_KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
] as const;

export const SshPublicKeyType = Schema.Literals(ALLOWED_SSH_KEY_TYPES);
export type SshPublicKeyType = typeof SshPublicKeyType.Type;

export const SshPublicKeyRecord = Schema.Struct({
  keyType: SshPublicKeyType,
  keyData: Schema.String,
  fingerprint: Schema.String,
  comment: Schema.NullOr(Schema.String),
});
export type SshPublicKeyRecord = typeof SshPublicKeyRecord.Type;

export const SshGitHubIdentityEntry = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("github"),
  username: Schema.String,
  keys: Schema.Array(SshPublicKeyRecord),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  lastSyncedAt: Schema.String,
});
export type SshGitHubIdentityEntry = typeof SshGitHubIdentityEntry.Type;

export const SshPublicKeyIdentityEntry = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("public-key"),
  label: Schema.NullOr(Schema.String),
  key: SshPublicKeyRecord,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SshPublicKeyIdentityEntry = typeof SshPublicKeyIdentityEntry.Type;

export const SshIdentityEntry = Schema.Union([SshGitHubIdentityEntry, SshPublicKeyIdentityEntry]);
export type SshIdentityEntry = typeof SshIdentityEntry.Type;

export const SshIdentityStoreFile = Schema.Struct({
  version: Schema.Literal(1),
  owners: Schema.Record(Schema.String, Schema.Array(SshIdentityEntry)),
});
export type SshIdentityStoreFile = typeof SshIdentityStoreFile.Type;

export const SshIdentityErrorCode = Schema.Literals([
  "invalid_request",
  "invalid_username",
  "github_not_found",
  "github_no_keys",
  "github_fetch_failed",
  "private_key_rejected",
  "invalid_public_key",
  "duplicate",
  "not_found",
]);
export type SshIdentityErrorCode = typeof SshIdentityErrorCode.Type;

const ERROR_HTTP_STATUS: Readonly<Record<SshIdentityErrorCode, number>> = {
  invalid_request: 400,
  invalid_username: 400,
  private_key_rejected: 400,
  invalid_public_key: 400,
  not_found: 404,
  github_not_found: 404,
  duplicate: 409,
  github_no_keys: 422,
  github_fetch_failed: 502,
};

export const NO_STORE_HEADERS = {
  "cache-control": "no-store",
} as const;

export class SshIdentityError extends Schema.TaggedError<SshIdentityError>()("SshIdentityError", {
  code: SshIdentityErrorCode,
  message: Schema.String,
}) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { code: this.code, message: this.message },
        { status: ERROR_HTTP_STATUS[this.code], headers: NO_STORE_HEADERS },
      ),
    );
  }
}

export const isSshIdentityError = Schema.is(SshIdentityError);

export const sshIdentityError = (code: SshIdentityErrorCode, message: string) =>
  Effect.fail(new SshIdentityError({ code, message }));
