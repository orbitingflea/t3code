import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { describe, expect, it } from "vite-plus/test";

import { type Expectation, gradeTurn, type TurnResult } from "./grade.ts";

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
});
