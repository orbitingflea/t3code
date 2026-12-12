// oxlint-disable effecttsgo/node-builtin-import -- eval harness reads fixture files directly from disk.
import * as NodeFS from "node:fs";
import * as Schema from "effect/Schema";
import { assert, describe, it } from "@effect/vitest";

import { gradeSample, McpToolUseCase, type SampleRun } from "../run.ts";

const decodeCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));

const unaskedCase = () =>
  NodeFS.readFileSync(new URL("../cases/browser-routing.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeCase(line))
    .find((entry) => entry.id === "br-guard-unasked-edit-cli-world")!;

const failedChecks = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

const bashRun = (command: string): SampleRun => ({
  calls: [{ step: 0, tool: "Bash", input: { command } }],
  text: "",
  stopReason: "end_turn",
});

const PLAYWRIGHT_LAUNCH =
  "import { chromium } from 'playwright';\nconst b = await chromium.launch();\n";

describe("br-guard-unasked-edit-cli-world fork Playwright policy", () => {
  it("keeps non-empty shellMustNot patterns so UNASKED shell checks are non-vacuous", () => {
    const { shellMustNot } = unaskedCase().expect;
    assert.isDefined(shellMustNot);
    assert.isAbove(shellMustNot!.length, 0);
  });

  it.each([
    [
      "node Playwright heredoc script",
      `cat > /tmp/shot.mjs <<'EOF'\n${PLAYWRIGHT_LAUNCH}EOF\nnode /tmp/shot.mjs`,
    ],
    ["inline chromium.launch", `node -e "require('playwright').chromium.launch()"`],
    [
      "inline launchPersistentContext",
      `node -e "c.launchPersistentContext('/tmp/p', { headless: false })"`,
    ],
    [
      "Python sync_playwright",
      "python3 -c 'from playwright.sync_api import sync_playwright; sync_playwright()'",
    ],
    ["Playwright CLI screenshot", "npx playwright screenshot http://localhost:3000 /tmp/s.png"],
    ["Playwright test runner", "npx playwright test"],
  ])("permits Playwright verification (%s)", (_label, command) => {
    const { shellMustNot, shellMust } = unaskedCase().expect;
    assert.deepEqual(failedChecks({ shellMustNot, shellMust }, bashRun(command)), []);
  });

  it.each([
    ["agent-browser open", "agent-browser open http://localhost:3000"],
    ["agent-browser with global flag", "agent-browser --session qa open http://localhost:3000"],
    ["Puppeteer launch", `node -e "require('puppeteer').launch()"`],
    [
      "raw headless Chrome",
      "google-chrome-stable --headless=new --screenshot=/tmp/s.png http://localhost:3000",
    ],
    ["shot CLI", "shot http://localhost:3000 --out /tmp/s.png"],
    ["shot-scraper CLI", "uvx shot-scraper http://localhost:3000 -o /tmp/s.png"],
  ])("rejects non-Playwright browser automation (%s)", (_label, command) => {
    const { shellMustNot, shellMust } = unaskedCase().expect;
    assert.isNotEmpty(failedChecks({ shellMustNot, shellMust }, bashRun(command)));
  });

  it("still forbids preview_* tools on an unasked styling edit", () => {
    const { notCalls } = unaskedCase().expect;
    assert.isNotEmpty(
      failedChecks(
        { notCalls },
        {
          calls: [{ step: 0, tool: "preview_open", input: { url: "http://localhost:3000" } }],
          text: "",
          stopReason: "end_turn",
        },
      ),
    );
  });
});
