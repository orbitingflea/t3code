import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { parseAndValidateSshPublicKey } from "./publicKey.ts";
import {
  isSshIdentityError,
  SshIdentityError,
  sshIdentityError,
  type SshPublicKeyRecord,
} from "./schema.ts";

const GITHUB_USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
const DEFAULT_GITHUB_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_GITHUB_MAX_BODY_BYTES = 65_536;
const GITHUB_USER_AGENT = "t3code-ssh-identities";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface FetchGitHubSshKeysOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export function normalizeGitHubUsername(raw: string): Effect.Effect<string, SshIdentityError> {
  if (typeof raw !== "string") {
    return sshIdentityError("invalid_username", "GitHub username must be a string.");
  }

  let candidate = raw.trim();
  if (candidate.length === 0) {
    return sshIdentityError("invalid_username", "Enter a GitHub username or profile URL.");
  }

  if (candidate.startsWith("@")) {
    candidate = candidate.slice(1);
  } else if (/^(?:https?:\/\/|(?:www\.)?github\.com\/)/i.test(candidate)) {
    const withScheme = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
    let parsed: URL;
    try {
      parsed = new URL(withScheme);
    } catch {
      return sshIdentityError("invalid_username", "Invalid GitHub profile URL.");
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      (hostname !== "github.com" && hostname !== "www.github.com") ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.port.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return sshIdentityError("invalid_username", "Enter a valid github.com username or URL.");
    }
    const pathname = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    if (pathname.length === 0 || pathname.includes("/")) {
      return sshIdentityError("invalid_username", "Enter a GitHub user profile URL, not a repo.");
    }
    candidate = pathname.replace(/\.keys$/i, "");
  }

  const normalized = candidate.toLowerCase();
  if (!GITHUB_USERNAME_PATTERN.test(normalized)) {
    return sshIdentityError("invalid_username", "Invalid GitHub username.");
  }

  return Effect.succeed(normalized);
}

const readBoundedResponseText = Effect.fn("ForkSshIdentities.readBoundedResponseText")(function* <
  E,
>(stream: Stream.Stream<Uint8Array, E>, contentLengthHeader: string | undefined, maxBytes: number) {
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return yield* sshIdentityError(
        "github_fetch_failed",
        "GitHub SSH keys response exceeded the maximum allowed size.",
      );
    }
  }

  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;

  yield* Stream.runForEach(stream, (chunk) => {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      return sshIdentityError(
        "github_fetch_failed",
        "GitHub SSH keys response exceeded the maximum allowed size.",
      );
    }
    chunks.push(chunk);
    return Effect.void;
  }).pipe(
    Effect.catchIf(
      (error): error is Exclude<E, SshIdentityError> => !isSshIdentityError(error),
      () => sshIdentityError("github_fetch_failed", "Failed to read GitHub SSH keys response."),
    ),
  );

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return yield* Effect.try({
    try: () => UTF8_DECODER.decode(combined),
    catch: () =>
      new SshIdentityError({
        code: "github_fetch_failed",
        message: "GitHub SSH keys response was not valid UTF-8.",
      }),
  });
});

export const fetchGitHubSshKeys = Effect.fn("ForkSshIdentities.fetchGitHubSshKeys")(function* (
  username: string,
  options?: FetchGitHubSshKeysOptions,
) {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GITHUB_FETCH_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? DEFAULT_GITHUB_MAX_BODY_BYTES;
  const httpClient = yield* HttpClient.HttpClient;

  // Outbound request carries only public GitHub username and generic headers; never user email.
  const request = HttpClientRequest.get(`https://github.com/${username}.keys`).pipe(
    HttpClientRequest.setHeader("accept", "text/plain"),
    HttpClientRequest.setHeader("user-agent", GITHUB_USER_AGENT),
  );

  const fetched = yield* Effect.scoped(
    Effect.gen(function* () {
      const response = yield* httpClient.execute(request).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Failed to reach GitHub for SSH keys", { username, cause }),
        ),
        Effect.mapError(
          () =>
            new SshIdentityError({
              code: "github_fetch_failed",
              message: "Failed to reach GitHub for SSH keys.",
            }),
        ),
      );

      if (response.status === 404) {
        return yield* sshIdentityError(
          "github_not_found",
          `GitHub user "${username}" was not found.`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* sshIdentityError(
          "github_fetch_failed",
          `GitHub returned status ${response.status} while fetching SSH keys.`,
        );
      }

      return yield* readBoundedResponseText(
        response.stream,
        response.headers["content-length"],
        maxBytes,
      );
    }),
  ).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));

  if (Option.isNone(fetched)) {
    return yield* sshIdentityError(
      "github_fetch_failed",
      "Timed out fetching SSH keys from GitHub.",
    );
  }

  const lines = fetched.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return yield* sshIdentityError(
      "github_no_keys",
      `GitHub user "${username}" has no public SSH keys.`,
    );
  }

  const keys: Array<SshPublicKeyRecord> = [];
  const seenFingerprints = new Set<string>();

  for (const line of lines) {
    const validated = yield* parseAndValidateSshPublicKey(line).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("GitHub returned invalid SSH key data", { username, cause }),
      ),
      Effect.mapError(
        () =>
          new SshIdentityError({
            code: "github_fetch_failed",
            message: `GitHub returned invalid SSH key data for "${username}".`,
          }),
      ),
    );
    if (!seenFingerprints.has(validated.fingerprint)) {
      seenFingerprints.add(validated.fingerprint);
      keys.push(validated);
    }
  }

  return keys as ReadonlyArray<SshPublicKeyRecord>;
});
