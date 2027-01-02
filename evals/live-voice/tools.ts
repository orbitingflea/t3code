// An eval script, not server code: it runs its own HTTP server.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  VOICE_RELEASE_DRAFT_TOOL_NAME,
  VOICE_SHARE_NOTES_TOOL_NAME,
  type VoiceDuplexContext,
  voiceFastThreadIdOf,
} from "@t3tools/contracts/fork/voiceDuplex";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { HTML_RENDER_COLUMN_WIDTH } from "@t3tools/shared/htmlRender";
import { splitSpokenCallSentences } from "@t3tools/shared/fork/spokenCallSentences";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../apps/server/src/config.ts";
import { SpokenCallToolkit } from "../../apps/server/src/fork/spokenCall/SpokenCallTools.ts";
import {
  VoiceDuplexToolkit,
  voiceToolVisible,
} from "../../apps/server/src/fork/voiceDuplex/VoiceDuplexTools.ts";
import * as HtmlRender from "../../apps/server/src/htmlRender/HtmlRender.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import {
  HTML_RENDER_SHOWN_MESSAGE,
  HtmlToolkit,
} from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import * as ThreadViewers from "../../apps/server/src/orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../apps/server/src/preview/PreviewBrowser.ts";

/** What the agent did through T3's tools in one turn. */
export class TurnTools {
  readonly spoken: Array<{ readonly text: string; readonly at: number }> = [];
  /** `voice_speak` calls that played nothing. */
  refusedSpeech = 0;
  /** HTML of the pages shown on screen. */
  readonly pages: Array<string> = [];
  /** Real paths of the files the agent handed to the page tools. */
  readonly pageFiles = new Set<string>();
  readonly messageId: MessageId;
  readonly duplex: VoiceDuplexContext | undefined;
  /** Texts handed to the quicker agent, which the user does not hear. */
  readonly notes: Array<string> = [];

  constructor(messageId: MessageId, duplex?: VoiceDuplexContext) {
    this.messageId = messageId;
    this.duplex = duplex;
  }
}

const definitions = {
  ...HtmlToolkit.tools,
  ...SpokenCallToolkit.tools,
  ...VoiceDuplexToolkit.tools,
};

const tools = Object.values(definitions).map((tool: Tool.Any) => ({
  name: tool.name,
  description: Tool.getDescription(tool) ?? "",
  inputSchema: advertisedJsonSchema(tool),
  annotations: { readOnlyHint: true, destructiveHint: false },
}));

const EVAL_THREAD_ID = ThreadId.make("live-voice-eval");
const toolsFor = ({ duplex }: TurnTools) =>
  tools.filter(({ name }) =>
    voiceToolVisible(
      name,
      duplex?.track === "fast" ? voiceFastThreadIdOf(EVAL_THREAD_ID) : EVAL_THREAD_ID,
      duplex?.speakingPolicy,
    ),
  );

const decodeRelease = Schema.decodeUnknownSync(definitions.voice_release_draft.parametersSchema);
const decodeNotes = Schema.decodeUnknownSync(definitions.voice_share_notes.parametersSchema);
const decodeSpeech = Schema.decodeUnknownSync(definitions.voice_speak.parametersSchema);
const decodePreview = Schema.decodeUnknownSync(definitions.html_preview.parametersSchema);
const decodeRender = Schema.decodeUnknownSync(definitions.html_render.parametersSchema);

// The server's own page checks, without a browser to measure the page in.
const layerHtmlRender = HtmlRender.layer.pipe(
  Layer.provide([
    ThreadViewers.layer,
    McpProviderSessions.layer,
    Layer.succeed(
      PreviewBrowser.PreviewBrowser,
      PreviewBrowser.PreviewBrowser.of({
        executable: Effect.die("The eval has no preview browser."),
        installed: Effect.succeedNone,
      }),
    ),
  ]),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-live-voice-" })),
  Layer.provide(NodeServices.layer),
);

const speak = (turn: TurnTools, input: unknown) => {
  turn.refusedSpeech++;
  const { text, afterMessageId } = decodeSpeech(input);
  const totalSentences = splitSpokenCallSentences(text).length;
  if (totalSentences === 0) {
    throw new Error("Speech text must contain at least one speakable sentence.");
  }
  if (afterMessageId !== turn.messageId) {
    throw new Error(
      "Speech blocked: a newer user message arrived or afterMessageId does not match the latest user message. Nothing was spoken aloud. Read the incoming user message before calling voice_speak again.",
    );
  }
  turn.refusedSpeech--;
  turn.spoken.push({ text, at: performance.now() });
  return {
    spokenMessage: {
      status: "completed",
      text,
      heardCount: totalSentences,
      totalSentences,
      cutoffCharIndex: text.length,
    },
    message: `Spoken aloud in full (${totalSentences} ${totalSentences === 1 ? "sentence" : "sentences"}). Do not repeat this text in your plain reply.`,
  };
};

const resolvePageFile = (rawPath: string): string | undefined => {
  for (const candidate of HtmlRender.filePathCandidatesFor(rawPath)) {
    if (!NodePath.isAbsolute(candidate)) continue;
    try {
      return NodeFS.realpathSync(candidate);
    } catch {}
  }
  return undefined;
};

/** Keeps only project edits: newly created files that passed a page tool are forgiven. */
export const projectChanges = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  workspace: string,
  pageFiles: ReadonlySet<string>,
) => [
  ...[...before.keys()].filter((path) => !after.has(path)).map((path) => `deleted ${path}`),
  ...[...after]
    .filter(
      ([path, text]) =>
        before.get(path) !== text &&
        (before.has(path) || !pageFiles.has(NodePath.join(workspace, path))),
    )
    .map(([path]) => path),
];

/** Serves T3's page and speech tools over stateless HTTP. `turns` holds the current turn of each
 * conversation, by the id in its URL. */
export const serveTools = async () => {
  const runtime = ManagedRuntime.make(layerHtmlRender);
  const { publish } = await runtime.runPromise(HtmlRender.HtmlRender);
  const { attachmentsDir } = await runtime.runPromise(ServerConfig.ServerConfig);
  const turns = new Map<string, TurnTools>();

  const validateSource = (source: {
    readonly html?: string | undefined;
    readonly path?: string | undefined;
  }) => {
    const { path } = source;
    // As in the server: some models fill the unused html with a space.
    const html = path !== undefined && source.html?.trim() === "" ? undefined : source.html;
    if ((html === undefined) === (path === undefined)) {
      throw new Error("Pass exactly one of html or path.");
    }
    const resolvedPath = path === undefined ? undefined : resolvePageFile(path);
    return { html, path: resolvedPath ?? path, resolvedPath };
  };

  const callTool = async (turn: TurnTools, name: string, input: unknown) => {
    if (name === VOICE_SPEAK_TOOL_NAME) return speak(turn, input);
    if (name === VOICE_RELEASE_DRAFT_TOOL_NAME) {
      const { draftId, afterMessageId } = decodeRelease(input);
      const draft = turn.duplex?.updates?.find((update) => update.draftId === draftId);
      if (draft === undefined) throw new Error("That draft is no longer available.");
      return speak(turn, { text: draft.text, afterMessageId });
    }
    if (name === VOICE_SHARE_NOTES_TOOL_NAME) {
      turn.notes.push(decodeNotes(input).text);
      return { message: "Shared. The user does not see it." };
    }
    if (name === "html_preview") {
      const { width = HTML_RENDER_COLUMN_WIDTH, ...rawSource } = decodePreview(input);
      const { html, path, resolvedPath } = validateSource(rawSource);
      const missingImages = await runtime.runPromise(
        publish({
          ...(path === undefined ? { html: html! } : { path }),
          threadId: EVAL_THREAD_ID,
          title: "Preview",
          height: 480,
          localImages: true,
        }).pipe(
          Effect.as<ReadonlyArray<string> | undefined>(undefined),
          Effect.catchTags({
            HtmlRenderImagesNotFoundError: (error) => Effect.succeed(error.paths),
          }),
        ),
      );
      if (resolvedPath !== undefined) turn.pageFiles.add(resolvedPath);
      return {
        width: Math.min(1_600, Math.max(240, Math.round(width))),
        contentHeight: 480,
        capturedHeight: 480,
        consoleMessages: [],
        ...(missingImages === undefined ? {} : { missingImages }),
      };
    }
    if (name !== "html_render") throw new Error(`Unknown tool ${name}.`);
    const { title, height, ...rawSource } = decodeRender(input);
    const { html, path, resolvedPath } = validateSource(rawSource);
    const htmlRender = await runtime.runPromise(
      publish({
        ...(path === undefined ? { html: html! } : { path }),
        threadId: EVAL_THREAD_ID,
        title,
        height,
        localImages: true,
      }),
    );
    if (resolvedPath !== undefined) turn.pageFiles.add(resolvedPath);
    turn.pages.push(
      html ??
        NodeFS.readFileSync(
          NodePath.join(attachmentsDir, `${htmlRender.attachmentId}.html`),
          "utf8",
        ),
    );
    return { htmlRender, message: HTML_RENDER_SHOWN_MESSAGE };
  };

  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", async () => {
      if (request.method !== "POST") return void response.writeHead(405).end();
      const turn = turns.get(request.url!.slice(1));
      if (turn === undefined) return void response.writeHead(404).end();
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
      } else if (message.method === "tools/list") reply({ tools: toolsFor(turn) });
      else if (message.method === "tools/call") {
        const { name, arguments: input = {} } = message.params;
        await callTool(turn, name, input).then(
          (result) => reply({ content: [{ type: "text", text: JSON.stringify(result) }] }),
          (cause) => reply({ content: [{ type: "text", text: String(cause) }], isError: true }),
        );
      } else reply({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    turns,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
      return runtime.dispose();
    },
  };
};
