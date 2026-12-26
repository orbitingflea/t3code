import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { parseAndValidateSshPublicKey } from "./publicKey.ts";
import { isSshIdentityError, SshIdentityError, sshIdentityError } from "./schema.ts";

/** A username, "@username", or a github.com profile or ".keys" address. */
const GITHUB_USER =
  /^(?:@|(?:https?:\/\/)?(?:www\.)?github\.com\/)?([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38})(?:\.keys)?\/*$/;

export interface FetchGitHubSshKeysOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export function normalizeGitHubUsername(raw: string): Effect.Effect<string, SshIdentityError> {
  const username = GITHUB_USER.exec(raw.trim().toLowerCase())?.[1];
  return username === undefined
    ? sshIdentityError("invalid_username", "Enter a GitHub username or profile URL.")
    : Effect.succeed(username);
}

const fetchFailed = (message: string) =>
  new SshIdentityError({ code: "github_fetch_failed", message });

const cancelResponseBody = (response: HttpClientResponse.HttpClientResponse) =>
  Option.match(HttpClientResponse.toWeb(response), {
    onNone: () => Effect.void,
    onSome: (web) =>
      Effect.promise(() => web.body?.cancel().catch(() => undefined) ?? Promise.resolve()),
  });

export const fetchGitHubSshKeys = Effect.fn("ForkSshIdentities.fetchGitHubSshKeys")(function* (
  username: string,
  { timeoutMs = 10_000, maxBytes = 65_536 }: FetchGitHubSshKeysOptions = {},
) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  // The request carries only the public username and generic headers, never the user's email.
  const request = HttpClientRequest.get(`https://github.com/${username}.keys`).pipe(
    HttpClientRequest.setHeader("accept", "text/plain"),
    HttpClientRequest.setHeader("user-agent", "t3code-ssh-identities"),
  );

  const body = yield* Effect.scoped(
    Effect.gen(function* () {
      const response = yield* httpClient.execute(request);
      if (response.status === 404) {
        yield* cancelResponseBody(response);
        return yield* sshIdentityError(
          "github_not_found",
          `GitHub user "${username}" was not found.`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        yield* cancelResponseBody(response);
        return yield* fetchFailed(
          `GitHub returned status ${response.status} while fetching SSH keys.`,
        );
      }
      return yield* response.stream.pipe(
        Stream.mapError(() => fetchFailed("Failed to read GitHub SSH keys response.")),
        Stream.limitBytes(ByteSize.bytes(maxBytes), () =>
          Stream.fail(fetchFailed("GitHub SSH keys response exceeded the maximum allowed size.")),
        ),
        Stream.decodeText,
        Stream.mkString,
      );
    }),
  ).pipe(
    Effect.timeout(timeoutMs),
    Effect.tapError((cause) => Effect.logDebug("Failed to fetch GitHub SSH keys", { cause })),
    Effect.mapError((error) =>
      isSshIdentityError(error) ? error : fetchFailed("Failed to reach GitHub for SSH keys."),
    ),
  );

  const lines = body.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return yield* sshIdentityError(
      "github_no_keys",
      `GitHub user "${username}" has no public SSH keys.`,
    );
  }
  return yield* Effect.forEach(lines, parseAndValidateSshPublicKey).pipe(
    Effect.tapError((cause) => Effect.logDebug("GitHub returned invalid SSH key data", { cause })),
    Effect.mapError(() => fetchFailed(`GitHub returned invalid SSH key data for "${username}".`)),
  );
});
