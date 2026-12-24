declare const __T3CODE_BUILD_CLI_RELEASE_REPOSITORY__: string | undefined;

const DEFAULT_CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";
const GITHUB_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

export function resolveDefaultCliReleaseRepository(
  override: string | undefined = typeof __T3CODE_BUILD_CLI_RELEASE_REPOSITORY__ === "string"
    ? __T3CODE_BUILD_CLI_RELEASE_REPOSITORY__
    : undefined,
): string {
  const trimmed = override?.trim() ?? "";
  const [owner, repo] = trimmed.split("/");
  if (
    GITHUB_SLUG_PATTERN.test(trimmed) &&
    owner !== "." &&
    owner !== ".." &&
    repo !== "." &&
    repo !== ".."
  ) {
    return trimmed;
  }
  return DEFAULT_CLI_RELEASE_REPOSITORY;
}
