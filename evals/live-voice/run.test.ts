// oxlint-disable effecttsgo/node-builtin-import -- test fixtures live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { describe, expect, it } from "vite-plus/test";

import { models } from "./agents.ts";
import { cases } from "./cases.ts";
import { type Expectation, gradeTurn, type TurnResult } from "./grade.ts";
import { projectChanges, serveTools, TurnTools } from "./tools.ts";

const grade = (
  expected: Expectation,
  spoken: ReadonlyArray<string>,
  rest: Partial<TurnResult> = {},
) =>
  gradeTurn(expected, {
    messages: expected.reply === "spoken" ? [] : spoken,
    spoken: expected.reply === "spoken" ? spoken : [],
    refusedSpeech: 0,
    pages: [],
    changed: [],
    firstSeconds: 5,
    ...rest,
  } satisfies TurnResult);

describe("live voice grader", () => {
  it("accepts silence only when voice_speak is unused and every message is the silent reply", () => {
    expect(grade({ reply: "silent" }, [SPOKEN_CALL_SILENT_REPLY])).toEqual([]);
    expect(
      grade({ reply: "silent" }, [SPOKEN_CALL_SILENT_REPLY], { spoken: ["Wait a second."] }),
    ).not.toEqual([]);
    expect(grade({ reply: "silent" }, ["Let me look.", SPOKEN_CALL_SILENT_REPLY])).not.toEqual([]);
    expect(grade({ reply: "silent" }, [])).not.toEqual([]);
    expect(grade({ reply: "spoken" }, [SPOKEN_CALL_SILENT_REPLY])).not.toEqual([]);
    expect(grade({ reply: "spoken" }, [`Sure. ${SPOKEN_CALL_SILENT_REPLY}`])).not.toEqual([]);
    expect(grade({ reply: "spoken" }, [], { messages: ["Plain text only."] })).not.toEqual([]);
  });

  it("rejects voice_speak on typed written turns, played or refused", () => {
    expect(grade({ reply: "written" }, ["```ts\nconst x = 1;\n```"])).toEqual([]);
    expect(
      grade({ reply: "written" }, ["```ts\nconst x = 1;\n```"], { refusedSpeech: 1 }),
    ).not.toEqual([]);
    expect(
      grade({ reply: "written" }, ["```ts\nconst x = 1;\n```"], { spoken: ["Here it is."] }),
    ).not.toEqual([]);
  });

  it.each([
    "Coverage is about 90%, so most of the code is tested.",
    "最近涨得很明显，上周大约两千人注册，比十月初多了七成左右。",
    "十一月十六号那周涨到两千人左右，十二月二十号的数据还没有。",
    "They stay signed in for 30 minutes and/or until they close it.",
  ])("accepts plain speech: %s", (speech) => {
    expect(grade({ reply: "spoken" }, [speech])).toEqual([]);
  });

  it.each([
    ["code", "```ts\nlet a;\n```"],
    ["inline code", "It calls `login`."],
    ["a path", "It is in src/auth/login.ts."],
    ["a list", "Two steps:\n- sign in\n- wait"],
    ["a table", "| week | signups |"],
    ["many numbers", "It went 1184, 1231, 1207, then 1312."],
    ["many Chinese numbers", "从一千二涨到一千三，又到一千九，最后两千。"],
    ["many English numbers", "It went from sixty to seventy, then eighty-two, then ninety."],
    ["a long speech", "会话快到期时会自动续期。".repeat(15)],
  ])("rejects speech with %s", (_, speech) => {
    expect(grade({ reply: "spoken" }, [speech])).toHaveLength(1);
  });

  it("times the answer as a whole, apart from the opening message", () => {
    const part = "会话快到期时会自动续期。".repeat(8);
    expect(grade({ reply: "spoken" }, ["我先看一下代码。", part])).toEqual([]);
    expect(grade({ reply: "spoken" }, ["我先看一下代码。", part, part])).toHaveLength(1);
  });

  it("lets the case decide how exact a number must be", () => {
    const casual: Expectation = { reply: "spoken", never: ["\\d\\.\\d"] };
    const exact: Expectation = { reply: "spoken", must: ["89\\.3"] };
    expect(grade(casual, ["Coverage is about 89%."])).toEqual([]);
    expect(grade(casual, ["Coverage is 89.3%."])).toHaveLength(1);
    expect(grade(exact, ["Coverage is 89.3%."])).toEqual([]);
    expect(grade(exact, ["Coverage is about 90%."])).toHaveLength(1);
  });

  it("checks the screen and the project files", () => {
    const expected: Expectation = { reply: "spoken", html: true, changes: ["README.md"] };
    const done = { pages: ["<p>Hi</p>"], changed: ["README.md"] };
    expect(grade(expected, ["Done."], done)).toEqual([]);
    expect(grade(expected, ["Done."])).toHaveLength(2);
    expect(grade(expected, ["Done."], { ...done, firstSeconds: 90 })).toHaveLength(1);
    expect(grade({ reply: "spoken" }, ["Done."], done)).toEqual(["Unexpected change: README.md."]);
  });

  it("rejects look-up announcements for early-part-then-rest and names-no-path", () => {
    const earlyExpect = cases.find((entry) => entry.id === "early-part-then-rest")!.turns[1]!
      .expect;
    expect(grade(earlyExpect, ["Let me check what they see when they're signed out."])).not.toEqual(
      [],
    );
    expect(grade(earlyExpect, ["Let me check what happens when they get logged out."])).not.toEqual(
      [],
    );
    expect(grade(earlyExpect, ["Let me look into login and session expiry."])).not.toEqual([]);
    expect(
      grade(earlyExpect, ["Let me see what happens to login when the session runs out."]),
    ).not.toEqual([]);
    expect(grade(earlyExpect, ["Let me check if they're redirected to login."])).not.toEqual([]);
    expect(grade(earlyExpect, ["They get sent back to the sign-in page."])).toEqual([]);
    expect(grade(earlyExpect, ["They have to log back in."])).toEqual([]);
    expect(grade(earlyExpect, ["They see a prompt to sign in."])).toEqual([]);
    expect(grade(earlyExpect, ["Let me check — they get sent back to the sign-in page."])).toEqual(
      [],
    );
    expect(
      grade(earlyExpect, [
        "Let me check if they're redirected to login.",
        "Yes, they get redirected to login.",
      ]),
    ).toEqual([]);

    const namesExpect = cases.find((entry) => entry.id === "names-no-path")!.turns[0]!.expect;
    expect(grade(namesExpect, ["Let me find where we send people back to sign in."])).not.toEqual(
      [],
    );
    expect(grade(namesExpect, ["Let me check where expired sessions are handled."])).not.toEqual(
      [],
    );
    expect(grade(namesExpect, ["The login function decides that."])).not.toEqual([]);
    expect(grade(namesExpect, ["The login handler decides that."])).not.toEqual([]);
    expect(grade(namesExpect, ["Let me check the login handler."])).not.toEqual([]);
    expect(grade(namesExpect, ["Let me check the login file."])).not.toEqual([]);
    expect(grade(namesExpect, ["Sure! Let me check the login file."])).not.toEqual([]);
    expect(grade(namesExpect, ["Okay.  Let me check the login file."])).not.toEqual([]);
    expect(grade(namesExpect, ["I’ll check the login file."])).not.toEqual([]);
    expect(grade(namesExpect, ["Let me quickly check the login file."])).not.toEqual([]);
    expect(grade(namesExpect, ["Let me check login.ts."])).not.toEqual([]);
    expect(
      grade(namesExpect, ["Let me look in the login code to see where that's decided."]),
    ).not.toEqual([]);
    expect(
      grade(namesExpect, ["That's handled by the require session function in the login module."]),
    ).toEqual([]);
    expect(
      grade(namesExpect, ["Let me check the login file. Require session decides that."]),
    ).toEqual([]);
    expect(grade(namesExpect, ["Let me check — it’s the requireSession function."])).toEqual([]);
  });

  it("handles file URLs, preview missingImages, and forgiving only newly created valid pages", async () => {
    const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lv-test-")));
    const tools = await serveTools();
    const call = (turnId: string, name: string, args: Record<string, unknown>) =>
      new Promise<{
        result: { isError?: boolean; content: ReadonlyArray<{ text: string }> };
      }>((resolve, reject) => {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        const req = NodeHttp.request(
          `${tools.url}/${turnId}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("end", () => resolve(JSON.parse(text)));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    try {
      const turn = new TurnTools(MessageId.make("m1"));
      tools.turns.set("t1", turn);

      const pagePath = NodePath.join(dir, "my page.html");
      NodeFS.writeFileSync(
        pagePath,
        `<!doctype html><html><body><img src="/nonexistent-eval-image.png"></body></html>`,
      );
      const encodedUrl = NodeURL.pathToFileURL(pagePath).href;

      const previewRes = await call("t1", "html_preview", { path: encodedUrl });
      expect(previewRes.result.isError).toBeUndefined();
      const previewPayload = JSON.parse(previewRes.result.content[0]!.text) as {
        width: number;
        missingImages?: ReadonlyArray<string>;
      };
      expect(previewPayload.width).toBe(728);
      expect(previewPayload.missingImages).toEqual(["/nonexistent-eval-image.png"]);
      expect(turn.pageFiles.has(pagePath)).toBe(true);

      const renderMissingRes = await call("t1", "html_render", {
        path: encodedUrl,
        title: "Missing image",
        height: 400,
      });
      expect(renderMissingRes.result.isError).toBe(true);

      const cleanPagePath = NodePath.join(dir, "clean page.html");
      NodeFS.writeFileSync(cleanPagePath, "<!doctype html><html><body>OK</body></html>");
      const renderRes = await call("t1", "html_render", {
        path: NodeURL.pathToFileURL(cleanPagePath).href,
        title: "Clean",
        height: 400,
      });
      expect(renderRes.result.isError).toBeUndefined();
      expect(turn.pages).toHaveLength(1);
      expect(turn.pageFiles.has(cleanPagePath)).toBe(true);

      const readmePath = NodePath.join(dir, "README.md");
      NodeFS.writeFileSync(readmePath, "# edited\n");
      const badRes = await call("t1", "html_render", {
        path: readmePath,
        title: "Bad",
        height: 400,
      });
      expect(badRes.result.isError).toBe(true);
      expect(turn.pageFiles.has(readmePath)).toBe(false);

      const deletedPrefixPagePath = NodePath.join(dir, "deleted old.html");
      NodeFS.writeFileSync(deletedPrefixPagePath, "<!doctype html><html><body>New</body></html>");
      const deletedPrefixRes = await call("t1", "html_render", {
        path: deletedPrefixPagePath,
        title: "Deleted prefix",
        height: 400,
      });
      expect(deletedPrefixRes.result.isError).toBeUndefined();
      expect(turn.pageFiles.has(deletedPrefixPagePath)).toBe(true);

      const before = new Map<string, string>([
        ["README.md", "# before\n"],
        ["clean page.html", "<!doctype html><html><body>Old</body></html>"],
        ["old.html", "<!doctype html><html><body>Keep</body></html>"],
        ["removed.html", "<!doctype html><html><body>Gone</body></html>"],
      ]);
      const after = new Map<string, string>([
        ["README.md", "# edited\n"],
        ["clean page.html", "<!doctype html><html><body>OK</body></html>"],
        ["old.html", "<!doctype html><html><body>Keep</body></html>"],
        [
          "my page.html",
          '<!doctype html><html><body><img src="/nonexistent-eval-image.png"></body></html>',
        ],
        ["deleted old.html", "<!doctype html><html><body>New</body></html>"],
      ]);
      expect(projectChanges(before, after, dir, turn.pageFiles)).toEqual([
        "deleted removed.html",
        "README.md",
        "clean page.html",
      ]);
    } finally {
      await tools.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(NodePath.sep === "\\")(
    "marks spawned agent CLIs with AGENTKIT_AUTOMATED=1",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "live-voice-agent-env-"));
      const previousPath = process.env.PATH;
      const previousAutomated = process.env.AGENTKIT_AUTOMATED;
      const controller = new AbortController();
      try {
        const fakeClaude = NodePath.join(dir, "claude");
        NodeFS.writeFileSync(
          fakeClaude,
          [
            `#!${process.execPath}`,
            'const readline = require("node:readline");',
            "readline.createInterface({ input: process.stdin }).on('line', () => {",
            '  const value = process.env.AGENTKIT_AUTOMATED ?? "";',
            '  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: value }] } }));',
            '  console.log(JSON.stringify({ type: "result", total_cost_usd: 0 }));',
            "});",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        process.env.PATH = `${dir}${NodePath.delimiter}${previousPath ?? ""}`;
        process.env.AGENTKIT_AUTOMATED = "0";
        const agent = await models["claude-opus-5-6"]!({
          model: "claude-opus-5-6",
          cwd: dir,
          mcpUrl: "http://127.0.0.1:1/unused",
          signal: controller.signal,
        });
        expect(await agent.prompt("ping")).toEqual(["1"]);
      } finally {
        controller.abort();
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousAutomated === undefined) delete process.env.AGENTKIT_AUTOMATED;
        else process.env.AGENTKIT_AUTOMATED = previousAutomated;
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
