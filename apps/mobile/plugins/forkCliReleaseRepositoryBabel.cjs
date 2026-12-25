const CLI_RELEASE_REPOSITORY_IDENTIFIER = "__T3CODE_BUILD_CLI_RELEASE_REPOSITORY__";

function resolveBuildCliReleaseRepository(env = process.env) {
  return (
    env.T3CODE_FORK_UPDATE_REPOSITORY?.trim() ||
    env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
    env.GITHUB_REPOSITORY?.trim() ||
    ""
  );
}

function forkCliReleaseRepositoryBabel({ types: t }) {
  return {
    name: "t3-fork-cli-release-repository",
    visitor: {
      Identifier(path) {
        if (path.node.name === CLI_RELEASE_REPOSITORY_IDENTIFIER && path.isReferencedIdentifier()) {
          path.replaceWith(t.stringLiteral(resolveBuildCliReleaseRepository()));
        }
      },
    },
  };
}

forkCliReleaseRepositoryBabel.resolveBuildCliReleaseRepository = resolveBuildCliReleaseRepository;

module.exports = forkCliReleaseRepositoryBabel;
