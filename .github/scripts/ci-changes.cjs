// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|cursor|vscode|devcontainer|macroscope|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
];

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web", "t3"]],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@t3tools/scripts"]],
  [/^native\/browser-secret\//, ["@t3tools/desktop"]],
  [/^native\/kde-snap-shot\//, ["@t3tools/desktop"]],
  [/^native\/libghostty-vt\//, ["@t3tools/web", "@t3tools/mobile-nitro"]],
  // apps/server/src/cloud/ConnectReachability.test.ts checks the guide's headings.
  [/^docs\/user\/t3-connect-troubleshooting\.md$/, ["t3"]],
  // apps/mobile-nitro imports/bundles/symlinks shared catalogs, assets, browser streams, and native sources from apps/mobile.
  [/^apps\/mobile\/gt\.config\.json$/, ["@t3tools/mobile-nitro"]],
  [/^apps\/mobile\/src\/i18n\/translations\//, ["@t3tools/mobile-nitro"]],
  [/^apps\/mobile\/assets\//, ["@t3tools/mobile-nitro"]],
  [
    /^apps\/mobile\/src\/features\/(browser\/preview-stream|devices\/device-stream)\.browser\.ts$/,
    ["@t3tools/mobile-nitro"],
  ],
  [/^apps\/mobile\/modules\/(t3-highlights|t3-terminal)\//, ["@t3tools/mobile-nitro"]],
  [
    /^apps\/mobile\/modules\/t3-preview-tunnel\/ios\/T3SocksListener\.swift$/,
    ["@t3tools/mobile-nitro"],
  ],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text, and each client's search
  // order to test where results land.
  "@t3tools/evals": [
    "t3",
    "@t3tools/client-runtime",
    "@t3tools/mobile",
    "@t3tools/mobile-nitro",
    "@t3tools/web",
  ],
  "@t3tools/provider-pi": ["@t3tools/client-runtime"],
  "@t3tools/scripts": [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/web",
    "t3",
    "@t3tools/provider-cursor",
  ],
};
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { t3: ["@t3tools/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//s;

// Startup, migration, settlement, and sidebar paths that decide whether an upgraded user's
// threads show after launch. Build runs scripts/smoke-desktop-app.ts for them, so they do not
// first fail in the release launch check.
const DESKTOP_LAUNCH = [
  /^apps\/desktop\/src\/((main|boot|compileCache|serverCompileCache)\.ts$|(app|backend|window)\/)/,
  /^apps\/desktop\/src\/electron\/(ElectronApp|ElectronProtocol|ElectronWindow)\.ts$/,
  /^apps\/web\/src\/((main|AppRoot|appInit)\.tsx|(bootstrap|router)\.ts)$/,
  /^apps\/web\/src\/.*sidebar/is,
  /^apps\/server\/src\/(bin|binMain|server|serverRuntimeStartup)\.ts$/,
  /^apps\/server\/src\/persistence\/Migrations/,
  /^apps\/server\/src\/orchestration-v2\/((ThreadSettlementService|ProjectionStore)\.ts$|legacy\/)/,
  /^packages\/contracts\/src\/settings\.ts$/,
  /^scripts\/(smoke-desktop-app\.ts|fixtures\/desktop-launch\/)/,
];

const OWN_TEST_JOB = new Set(["t3", "@t3tools/web", "@t3tools/monorepo"]);
const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
];
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

function canPrecedingTokenStartDivision(prev) {
  if (!prev) return false;
  if (
    prev.type === "number" ||
    prev.type === "string" ||
    prev.type === "template" ||
    prev.type === "regex"
  ) {
    return true;
  }
  if (prev.type === "ident") return !REGEX_PREFIX_KEYWORDS.has(prev.value);
  return prev.value === ")" || prev.value === "]" || prev.value === "++" || prev.value === "--";
}

function tokenizeConfig(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let i = 0;

  const scanTemplateText = () => {
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
      } else if (ch === "`") {
        i++;
        tokens.push({ type: "template", value: "" });
        return;
      } else if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        templateBraceDepths.push(0);
        tokens.push({ type: "punct", value: "${" });
        return;
      } else {
        i++;
      }
    }
  };

  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let value = "";
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < source.length) {
          value += source[i + 1];
          i += 2;
        } else {
          value += source[i];
          i++;
        }
      }
      i++;
      tokens.push({ type: "string", value });
      continue;
    }
    if (ch === "`") {
      i++;
      scanTemplateText();
      continue;
    }
    if (ch === "/" && !canPrecedingTokenStartDivision(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) {
          i++;
          while (i < source.length && /[A-Za-z]/.test(source[i])) i++;
          break;
        }
        i++;
      }
      tokens.push({ type: "regex", value: "" });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ type: "ident", value: source.slice(start, i) });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i++;
      while (i < source.length && /[A-Za-z0-9._]/.test(source[i])) i++;
      tokens.push({ type: "number", value: source.slice(start, i) });
      continue;
    }
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      }
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top === 0) {
          templateBraceDepths.pop();
          i++;
          scanTemplateText();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      tokens.push({ type: "punct", value: ch + ch });
      i += 2;
      continue;
    }
    tokens.push({ type: "punct", value: ch });
    i++;
  }
  return tokens;
}

function findObjectProperty(tokens, openBraceIndex, propName) {
  let depth = 0;
  let atMemberStart = true;
  for (let i = openBraceIndex + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "punct") {
      if (token.value === "{" || token.value === "(" || token.value === "[") {
        depth++;
        atMemberStart = false;
        continue;
      }
      if (token.value === "}" || token.value === ")" || token.value === "]") {
        if (depth === 0) return -1;
        depth--;
        continue;
      }
      if (depth === 0 && token.value === ",") {
        atMemberStart = true;
        continue;
      }
    }
    if (depth === 0 && atMemberStart) {
      atMemberStart = false;
      if (
        (token.type === "ident" || token.type === "string") &&
        token.value === propName &&
        tokens[i + 1]?.type === "punct" &&
        tokens[i + 1].value === ":"
      ) {
        return i + 2;
      }
    }
  }
  return -1;
}

// Vite+ lets packages define cached `test` tasks in vite.config.* instead of package.json scripts.
function hasViteTestTask(dir) {
  for (const configFile of VITE_CONFIG_FILES) {
    const configPath = path.join(root, dir, configFile);
    if (!fs.existsSync(configPath)) continue;
    const tokens = tokenizeConfig(fs.readFileSync(configPath, "utf8"));
    for (let i = 0; i < tokens.length - 2; i++) {
      const token = tokens[i];
      const prev = tokens[i - 1];
      if (
        prev?.type === "punct" &&
        (prev.value === "{" || prev.value === ",") &&
        (token.type === "ident" || token.type === "string") &&
        token.value === "run" &&
        tokens[i + 1].type === "punct" &&
        tokens[i + 1].value === ":" &&
        tokens[i + 2].type === "punct" &&
        tokens[i + 2].value === "{"
      ) {
        const tasksValue = findObjectProperty(tokens, i + 2, "tasks");
        if (
          tasksValue !== -1 &&
          tokens[tasksValue]?.type === "punct" &&
          tokens[tasksValue].value === "{" &&
          findObjectProperty(tokens, tasksValue, "test") !== -1
        ) {
          return true;
        }
      }
    }
    return false;
  }
  return false;
}

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test) || hasViteTestTask(dir),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, roots) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  let end = file.lastIndexOf("/");
  while (end > 0) {
    const owner = roots.get(file.slice(0, end));
    if (owner) return [owner.name, ...extra];
    end = file.lastIndexOf("/", end - 1);
  }
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  const roots = new Map(packages.map((pkg) => [pkg.dir, pkg]));
  let affected = new Set();
  let everything = full || files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    const owners = ownersOf(file, roots);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) affected.add(owner);
    }
  }

  // Release smoke reads scripts/ itself, not what the scripts tests read.
  let scriptsChanged = everything;
  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    scriptsChanged = affected.has("@t3tools/scripts");
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  const desktopLaunch =
    everything ||
    files.some(
      (file) => !/\.test\.tsx?$/.test(file) && DESKTOP_LAUNCH.some((pattern) => pattern.test(file)),
    );

  return {
    affected: [...affected].sort(),
    outputs: {
      build: has("@t3tools/desktop") || has("t3") || has("@t3tools/web") || desktopLaunch,
      desktop_launch: desktopLaunch,
      test: tested.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_web: has("@t3tools/web"),
      test_server: has("t3"),
      rust: everything || rust,
      release_smoke: scriptsChanged,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  // NUL-separated (`git diff -z`): newline-separated output quotes unusual paths.
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\0")
          .filter(Boolean);
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { readWorkspace, decide };

if (require.main === module) main();
