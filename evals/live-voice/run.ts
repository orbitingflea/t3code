#!/usr/bin/env node
// An eval script, not server code: it reads and writes files directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  appendLiveVoicePromptContext,
  createLiveVoiceContextRecord,
} from "@t3tools/shared/fork/liveVoicePrompt";

import { type Agent, models, type Usage } from "./agents.ts";
import { cases, project } from "./cases.ts";
import { type Case, gradeTurn, type Turn, type TurnResult } from "./grade.ts";
import { projectChanges, serveTools, TurnTools } from "./tools.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "6" },
    baseline: { type: "string" },
  },
});
if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
const outDirectory = NodePath.resolve(values.out);
const chosenModels = values.model ?? Object.keys(models);
const chosenCases = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;
for (const model of chosenModels) if (!models[model]) throw new Error(`Unknown model ${model}.`);
if (chosenCases.length === 0) throw new Error("No case has that id.");
const samples = Number(values.samples);
const concurrency = Number(values.concurrency);
if (!(samples >= 1 && concurrency >= 1)) throw new Error("Use at least 1 sample and 1 at a time.");

interface Row {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly problems: ReadonlyArray<string>;
  readonly turns: ReadonlyArray<
    TurnResult & {
      readonly say: string;
      /** How long the user waited for the end of the turn. */
      readonly seconds: number;
    }
  >;
  readonly usage: Usage;
}

const snapshot = (workspace: string) =>
  new Map(
    NodeFS.readdirSync(workspace, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => NodePath.join(entry.parentPath, entry.name))
      .map((path) => [
        NodePath.relative(workspace, path).replaceAll(NodePath.sep, "/"),
        NodeFS.readFileSync(path, "utf8"),
      ]),
  );

/** What the turn did to the project. */
const changedFiles = (before: Map<string, string>, after: Map<string, string>) => [
  ...[...before.keys()].filter((path) => !after.has(path)).map((path) => `deleted ${path}`),
  ...[...after].filter(([path, text]) => before.get(path) !== text).map(([path]) => path),
];

const promptText = (turn: Turn, messageId: MessageId) =>
  turn.typed
    ? turn.say
    : appendLiveVoicePromptContext(
        turn.say,
        {
          version: 1,
          records: [createLiveVoiceContextRecord({ replyMode: "spoken", ...turn.context })],
        },
        messageId,
      );

const converse = async (entry: Case, model: string, sample: number): Promise<Row> => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acme-")));
  const workspace = NodePath.join(root, "shop");
  for (const [path, text] of Object.entries(project)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(workspace, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workspace, path), text);
  }
  const id = `${model}_${entry.id}_${sample + 1}`;
  const messageId = (index: number) =>
    MessageId.make(`eval_${entry.id}_${sample + 1}_${index + 1}`);
  tools.turns.set(id, new TurnTools(messageId(0)));
  const turns: Array<Row["turns"][number]> = [];
  const problems: Array<string> = [];
  const conversation = new AbortController();
  let agent: Agent | undefined;
  try {
    agent = await models[model]!({
      model,
      cwd: workspace,
      mcpUrl: `${tools.url}/${id}`,
      signal: conversation.signal,
    });
    for (const [index, turn] of entry.turns.entries()) {
      const before = snapshot(workspace);
      const used = new TurnTools(messageId(index));
      tools.turns.set(id, used);
      const started = performance.now();
      const seconds = (at: number) => Math.round((at - started) / 1000);
      const messages = await agent.prompt(promptText(turn, used.messageId));
      const ended = performance.now();
      const result = {
        say: turn.say,
        messages,
        spoken: used.spoken.map(({ text }) => text),
        refusedSpeech: used.refusedSpeech,
        pages: used.pages,
        changed: projectChanges(
          before,
          changedFiles(before, snapshot(workspace)),
          workspace,
          used.pageFiles,
        ),
        ...(used.spoken[0] ? { firstSeconds: seconds(used.spoken[0].at) } : {}),
        seconds: seconds(ended),
      };
      turns.push(result);
      problems.push(
        ...gradeTurn(turn.expect, result).map((problem) => `Turn ${index + 1}: ${problem}`),
      );
    }
  } catch (cause) {
    problems.push(`The sample did not run: ${String(cause)}`);
  } finally {
    conversation.abort();
    tools.turns.delete(id);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
  return { model, case: entry.id, sample, problems, turns, usage: agent?.usage() ?? {} };
};

/** Half or more of a case's samples failing is the case failing. */
const verdict = (rows: ReadonlyArray<Row>, model: string, id: string) => {
  const own = rows.filter((row) => row.model === model && row.case === id);
  const good = own.filter((row) => row.problems.length === 0).length;
  if (own.length === 0) return "not run";
  return `${good}/${own.length} ${good > own.length / 2 ? "pass" : "FAIL"}`;
};

const cost = (rows: ReadonlyArray<Row>) => {
  const total = (unit: keyof Usage) => rows.reduce((sum, { usage }) => sum + (usage[unit] ?? 0), 0);
  const [dollars, tokens] = [total("dollars"), total("tokens")];
  if (dollars > 0) return `$${dollars.toFixed(2)}`;
  return tokens > 0 ? `${Math.round(tokens / 1000)}k tokens` : "not reported by its CLI";
};

const summarize = (rows: ReadonlyArray<Row>, baseline: ReadonlyArray<Row> | undefined) => {
  const lines = [
    `| case | ${chosenModels.join(" | ")} |`,
    `|---|${"---|".repeat(chosenModels.length)}`,
  ];
  for (const { id } of chosenCases) {
    const cells = chosenModels.map(
      (model) =>
        verdict(rows, model, id) + (baseline ? ` (was ${verdict(baseline, model, id)})` : ""),
    );
    lines.push(`| ${id} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  for (const model of chosenModels) {
    lines.push(`- Cost of ${model}: ${cost(rows.filter((row) => row.model === model))}`);
  }
  lines.push("", "## Transcripts", "");
  for (const row of rows) {
    lines.push(`### ${row.case}, ${row.model}, sample ${row.sample + 1}`, "");
    for (const problem of row.problems) lines.push(`- FAILED: ${problem}`);
    for (const turn of row.turns) {
      lines.push(`- User: ${turn.say}`);
      for (const text of turn.spoken) lines.push(`- Spoken: ${text.replaceAll("\n", "\n  ")}`);
      for (const text of turn.messages) lines.push(`- Agent: ${text.replaceAll("\n", "\n  ")}`);
      const pages = turn.pages.length > 0 ? `, ${turn.pages.length} shown on screen` : "";
      const changed = turn.changed.length > 0 ? `, changes: ${turn.changed.join(", ")}` : "";
      const wait =
        turn.firstSeconds === undefined
          ? "nothing said aloud, "
          : `first heard after ${turn.firstSeconds} s, `;
      lines.push(`- ${wait}done after ${turn.seconds} s${pages}${changed}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
};

// Read before the run: the baseline may be the results file this run overwrites.
const baseline = values.baseline
  ? NodeFS.readFileSync(values.baseline, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Row)
  : undefined;
NodeFS.mkdirSync(outDirectory, { recursive: true });
const tools = await serveTools();

const jobs = chosenModels.flatMap((model) =>
  chosenCases.flatMap((entry) =>
    Array.from({ length: samples }, (_, sample) => ({ model, entry, sample })),
  ),
);
const rows: Array<Row> = [];
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < jobs.length) {
      const index = next++;
      const { model, entry, sample } = jobs[index]!;
      rows[index] = await converse(entry, model, sample);
    }
  }),
);
await tools.close();

NodeFS.writeFileSync(
  NodePath.join(outDirectory, "results.ndjson"),
  rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
);
const summary = summarize(rows, baseline);
NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), summary);
process.stdout.write(summary.split("\n## Transcripts")[0]!);
