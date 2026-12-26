import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  assertOwnWorktreePackages,
  OWN_WORKTREE_PACKAGES_MESSAGE,
} from "../../scripts/lib/mobile-own-packages.cjs";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("guards Android prebuild and Gradle against shared worktree packages", async () => {
  const config = await loadConfig("development");
  expect(config.plugins).toContain("./plugins/withAndroidOwnPackages.cjs");

  const require = NodeModule.createRequire(import.meta.url);
  const plugin = require("./plugins/withAndroidOwnPackages.cjs") as {
    applyAndroidOwnPackagesGuard: (contents: string) => string;
  };

  const settings = "pluginManagement {\n  includeBuild(reactNativeGradlePlugin)\n}\n";
  const guarded = plugin.applyAndroidOwnPackagesGuard(settings);
  const guardIndex = guarded.indexOf("GradleException");
  expect(guardIndex).toBeGreaterThan(-1);
  expect(guardIndex).toBeLessThan(guarded.indexOf("includeBuild(reactNativeGradlePlugin)"));
  expect(plugin.applyAndroidOwnPackagesGuard(guarded)).toBe(guarded);

  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-own-packages-"));
  try {
    const repo = NodePath.join(root, "worktree");
    const mobile = NodePath.join(repo, "apps", "mobile");
    const ownExpo = NodePath.join(repo, "node_modules", ".pnpm", "expo");
    const sharedExpo = NodePath.join(root, "worktree-store", "expo");
    NodeFS.mkdirSync(NodePath.join(mobile, "node_modules"), { recursive: true });
    NodeFS.mkdirSync(ownExpo, { recursive: true });
    NodeFS.mkdirSync(sharedExpo, { recursive: true });

    const expoLink = NodePath.join(mobile, "node_modules", "expo");
    NodeFS.symlinkSync(sharedExpo, expoLink, "junction");
    expect(() => assertOwnWorktreePackages(mobile)).toThrow(OWN_WORKTREE_PACKAGES_MESSAGE);

    NodeFS.rmSync(expoLink);
    NodeFS.symlinkSync(ownExpo, expoLink, "junction");
    expect(() => assertOwnWorktreePackages(mobile)).not.toThrow();
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
