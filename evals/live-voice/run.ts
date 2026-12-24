#!/usr/bin/env node
// An eval script, not server code: it reads and writes files directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  appendLiveVoicePromptContext,
  createLiveVoiceContextRecord,
  isSilentSpokenCallReply,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { splitSpokenCallSentences } from "@t3tools/shared/fork/spokenCallSentences";
import * as Tool from "effect/ai/Tool";

import { SpokenCallToolkit } from "../../apps/server/src/fork/spokenCall/SpokenCallTools.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import {
  HTML_RENDER_SHOWN_MESSAGE,
  HtmlToolkit,
} from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { models } from "./agents.ts";
import { cases, project } from "./cases.ts";
import { type Case, gradeTurn, type Turn, type TurnResult } from "./grade.ts";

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
}

/** Pages shown so far, by the workspace that showed them. */
const shown = new Map<string, Array<string>>();
/** Spoken `voice_speak` entries per workspace. */
const spokenByWorkspace = new Map<string, Array<{ readonly text: string; readonly at: number }>>();
/** Latest user message ID per workspace for `voice_speak.afterMessageId` validation. */
const latestMessageIdByWorkspace = new Map<string, MessageId>();

const tools = [...Object.values(HtmlToolkit.tools), ...Object.values(SpokenCallToolkit.tools)].map(
  (tool: Tool.Any) => ({
    name: tool.name,
    description: Tool.getDescription(tool) ?? "",
    inputSchema: advertisedJsonSchema(tool),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }),
);

const callTool = (workspace: string, name: string, input: Record<string, unknown>) => {
  if (name === VOICE_SPEAK_TOOL_NAME) {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    const afterMessageId = typeof input.afterMessageId === "string" ? input.afterMessageId : "";
    if (!text) throw new Error("Speech text must contain at least one speakable sentence.");
    const latestMessageId = latestMessageIdByWorkspace.get(workspace);
    if (latestMessageId !== undefined && afterMessageId !== latestMessageId) {
      throw new Error(
        `Speech blocked: a newer user message (${latestMessageId}) arrived after ${afterMessageId || "<missing>"}. Nothing was spoken aloud.`,
      );
    }
    const spans = splitSpokenCallSentences(text);
    spokenByWorkspace.get(workspace)!.push({ text, at: performance.now() });
    return {
      spokenMessage: {
        status: "completed",
        text,
        heardCount: spans.length,
        totalSentences: spans.length,
        cutoffCharIndex: text.length,
      },
      message: `Spoken aloud in full (${spans.length} ${spans.length === 1 ? "sentence" : "sentences"}). Do not repeat this text in your plain reply.`,
    };
  }
  if (typeof input.path !== "string" && typeof input.html !== "string") {
    throw new Error("Provide html or path.");
  }
  const page =
    typeof input.path === "string"
      ? NodeFS.readFileSync(NodePath.resolve(workspace, input.path), "utf8")
      : String(input.html);
  if (name === "html_preview") {
    const width = Number(input.width ?? 720);
    return { width, contentHeight: 480, capturedHeight: 480, consoleMessages: [] };
  }
  shown.get(workspace)!.push(page);
  return {
    htmlRender: { title: input.title ?? "", height: input.height ?? 480 },
    message: HTML_RENDER_SHOWN_MESSAGE,
  };
};

/** T3's page tools over stateless HTTP. The URL's `cwd` says which conversation calls. */
const mcpServer = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += String(chunk)));
  request.on("end", () => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const workspace = new URL(request.url!, "http://localhost").searchParams.get("cwd");
    if (workspace === null || !shown.has(workspace)) return void response.writeHead(404).end();
    const message = JSON.parse(body) as { id?: number; method: string; params?: any };
    if (message.id === undefined) return void response.writeHead(202).end();
    const reply = (result: unknown) =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    if (message.method === "initialize") {
      reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "t3-code", version: "1.0.0" },
      });
    } else if (message.method === "tools/list") reply({ tools });
    else if (message.method === "tools/call") {
      try {
        const { name, arguments: input = {} } = message.params;
        const text = JSON.stringify(callTool(workspace, name, input));
        reply({ content: [{ type: "text", text }] });
      } catch (cause) {
        reply({ content: [{ type: "text", text: String(cause) }], isError: true });
      }
    } else reply({});
  });
});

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

/** What the turn did to the project. A new page is left out: it may be saved before it is shown. */
const changedFiles = (before: Map<string, string>, after: Map<string, string>) => [
  ...[...before.keys()].filter((path) => !after.has(path)).map((path) => `deleted ${path}`),
  ...[...after]
    .filter(([path, text]) => before.get(path) !== text)
    .filter(([path]) => before.has(path) || !path.endsWith(".html"))
    .map(([path]) => path),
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

const converse = async (entry: Case, model: string, sample: number, port: number): Promise<Row> => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acme-"));
  const workspace = NodePath.join(root, "shop");
  for (const [path, text] of Object.entries(project)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(workspace, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workspace, path), text);
  }
  shown.set(workspace, []);
  spokenByWorkspace.set(workspace, []);
  const turns: Array<Row["turns"][number]> = [];
  const problems: Array<string> = [];
  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp?cwd=${encodeURIComponent(workspace)}`;
    const agent = await models[model]!({ model, cwd: workspace, mcpUrl });
    try {
      for (const [index, turn] of entry.turns.entries()) {
        const before = snapshot(workspace);
        const pagesBefore = shown.get(workspace)!.length;
        const spokenBefore = spokenByWorkspace.get(workspace)!.length;
        const messageId = MessageId.make(`eval_${entry.id}_${sample + 1}_${index + 1}`);
        latestMessageIdByWorkspace.set(workspace, messageId);
        const started = performance.now();
        const messages = await agent.prompt(promptText(turn, messageId));
        const ended = performance.now();
        const turnSpoken = spokenByWorkspace.get(workspace)!.slice(spokenBefore);
        const heardAt = turn.typed
          ? messages.find(({ text }) => text.trim() && !isSilentSpokenCallReply(text))?.at
          : turnSpoken[0]?.at;
        const result = {
          say: turn.say,
          messages: messages.map(({ text }) => text),
          spoken: turnSpoken.map(({ text }) => text),
          pages: shown.get(workspace)!.slice(pagesBefore),
          changed: changedFiles(before, snapshot(workspace)),
          firstSeconds: Math.round(((heardAt ?? ended) - started) / 1000),
          seconds: Math.round((ended - started) / 1000),
        };
        turns.push(result);
        problems.push(
          ...gradeTurn(turn.expect, result).map((problem) => `Turn ${index + 1}: ${problem}`),
        );
      }
    } finally {
      agent.close();
    }
  } catch (cause) {
    problems.push(`The sample did not run: ${String(cause)}`);
  } finally {
    shown.delete(workspace);
    spokenByWorkspace.delete(workspace);
    latestMessageIdByWorkspace.delete(workspace);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
  return { model, case: entry.id, sample, problems, turns };
};

/** Half or more of a case's samples failing is the case failing. */
const verdict = (rows: ReadonlyArray<Row>, model: string, id: string) => {
  const own = rows.filter((row) => row.model === model && row.case === id);
  const good = own.filter((row) => row.problems.length === 0).length;
  if (own.length === 0) return "not run";
  return `${good}/${own.length} ${good > own.length / 2 ? "pass" : "FAIL"}`;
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
  lines.push("", "## Transcripts", "");
  for (const row of rows) {
    lines.push(`### ${row.case}, ${row.model}, sample ${row.sample + 1}`, "");
    for (const problem of row.problems) lines.push(`- FAILED: ${problem}`);
    for (const turn of row.turns) {
      lines.push(`- User: ${turn.say}`);
      for (const text of turn.spoken ?? []) {
        lines.push(`- Spoken: ${text.replaceAll("\n", "\n  ")}`);
      }
      for (const text of turn.messages) lines.push(`- Agent: ${text.replaceAll("\n", "\n  ")}`);
      const pages = turn.pages.length > 0 ? `, ${turn.pages.length} shown on screen` : "";
      const changed = turn.changed.length > 0 ? `, changes: ${turn.changed.join(", ")}` : "";
      const heard =
        (turn.spoken?.length ?? 0) > 0 ||
        turn.messages.some((text) => text.trim() && !isSilentSpokenCallReply(text));
      const wait = heard ? `first heard after ${turn.firstSeconds} s, ` : "nothing said, ";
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
await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
const { port } = mcpServer.address() as { port: number };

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
      rows[index] = await converse(entry, model, sample, port);
    }
  }),
);
mcpServer.close();
mcpServer.closeAllConnections();

NodeFS.writeFileSync(
  NodePath.join(outDirectory, "results.ndjson"),
  rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
);
const summary = summarize(rows, baseline);
NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), summary);
process.stdout.write(summary.split("\n## Transcripts")[0]!);
