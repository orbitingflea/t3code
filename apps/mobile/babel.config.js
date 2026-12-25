const { precomputeMessages, lowerTaggedTemplates } = require("@generaltranslation/compiler/babel");
const forkCliReleaseRepository = require("./plugins/forkCliReleaseRepositoryBabel.cjs");

module.exports = function (api) {
  if (typeof api.cache?.using === "function") {
    api.cache.using(() => forkCliReleaseRepository.resolveBuildCliReleaseRepository());
  } else {
    api.cache(true);
  }
  return {
    // GT's plugins run before the preset's compiler. The first hashes each message at build time,
    // which Hermes is slow to do on a phone. The second turns tagged templates into calls: React
    // Compiler skips a component that holds a tagged template with a value in it.
    plugins: [precomputeMessages, lowerTaggedTemplates, forkCliReleaseRepository],
    presets: [["babel-preset-expo", { unstable_transformImportMeta: true }]],
  };
};
