const { withFinalizedMod, withSettingsGradle } = require("expo/config-plugins");
const {
  OWN_WORKTREE_PACKAGES_MESSAGE,
  assertOwnWorktreePackages,
} = require("../../../scripts/lib/mobile-own-packages.cjs");

const GUARD_MARKER = "withAndroidOwnPackages";

const GRADLE_GUARD = `
  // Gradle writes build outputs into package folders; added by ${GUARD_MARKER}.
  def worktreeRoot = new File(rootDir, "../../..").canonicalFile.toPath()
  def expoPackage = new File(rootDir, "../node_modules/expo").canonicalFile.toPath()
  if (!expoPackage.startsWith(worktreeRoot)) {
    throw new org.gradle.api.GradleException("${OWN_WORKTREE_PACKAGES_MESSAGE}")
  }`;

function applyAndroidOwnPackagesGuard(contents) {
  if (contents.includes(GRADLE_GUARD)) {
    return contents;
  }
  if (contents.includes(GUARD_MARKER)) {
    throw new Error(
      "withAndroidOwnPackages: settings.gradle has an older version of this plugin's guard; run expo prebuild with --clean.",
    );
  }
  const anchor = "pluginManagement {";
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      "withAndroidOwnPackages: could not find pluginManagement in settings.gradle — the Expo template changed; update the plugin anchor.",
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + GRADLE_GUARD + contents.slice(end);
}

function withAndroidOwnPackages(config) {
  config = withSettingsGradle(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "groovy") {
      throw new Error("withAndroidOwnPackages: settings.gradle must be Groovy.");
    }
    nextConfig.modResults.contents = applyAndroidOwnPackagesGuard(nextConfig.modResults.contents);
    return nextConfig;
  });
  return withFinalizedMod(config, [
    "android",
    (nextConfig) => {
      assertOwnWorktreePackages(nextConfig.modRequest.projectRoot);
      return nextConfig;
    },
  ]);
}

withAndroidOwnPackages.applyAndroidOwnPackagesGuard = applyAndroidOwnPackagesGuard;

module.exports = withAndroidOwnPackages;
