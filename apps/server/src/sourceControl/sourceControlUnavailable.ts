import { PullRequestUnavailableError } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isSourceControlProviderError = Schema.is(SourceControlProviderError);
const isPullRequestProviderError = Schema.is(PullRequestProviderError);
const isPullRequestUnavailableError = Schema.is(PullRequestUnavailableError);

/**
 * Expected server-side unavailability (missing CLI, unauthenticated or disabled host,
 * brokered CLI without raw token access, or unsupported provider) that background
 * sweeps log at debug instead of warning on every run.
 */
export function isSourceControlUnavailableError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      isSourceControlProviderError(current) &&
      (current.reason === "unauthenticated" || current.reason === "missing-tool")
    ) {
      return true;
    }
    if (
      isPullRequestProviderError(current) &&
      (current.reason === "unauthenticated" || current.reason === "missing-tool")
    ) {
      return true;
    }
    if (
      isPullRequestUnavailableError(current) &&
      (current.reason === "cli-unauthenticated" ||
        current.reason === "cli-missing" ||
        current.reason === "provider-unsupported")
    ) {
      return true;
    }
    current =
      typeof current === "object" && "cause" in current
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return false;
}

export function isSourceControlUnavailableCause(cause: Cause.Cause<unknown>): boolean {
  return Option.exists(Cause.findErrorOption(cause), isSourceControlUnavailableError);
}
