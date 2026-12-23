import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { describe, expect, it } from "vite-plus/test";

import { type Expectation, gradeTurn, type TurnResult } from "./grade.ts";

const grade = (expected: Expectation, messages: ReadonlyArray<string>, rest = {}) =>
  gradeTurn(expected, {
    messages,
    pages: [],
    changed: [],
    firstSeconds: 5,
    ...rest,
  } satisfies TurnResult);

describe("live voice grader", () => {
  it("accepts silence only when every message is the silent reply", () => {
    expect(grade({ reply: "silent" }, [SPOKEN_CALL_SILENT_REPLY])).toEqual([]);
    expect(grade({ reply: "silent" }, ["Let me look.", SPOKEN_CALL_SILENT_REPLY])).not.toEqual([]);
    expect(grade({ reply: "silent" }, [])).not.toEqual([]);
    expect(grade({ reply: "spoken" }, [SPOKEN_CALL_SILENT_REPLY])).not.toEqual([]);
    expect(grade({ reply: "spoken" }, [`Sure. ${SPOKEN_CALL_SILENT_REPLY}`])).not.toEqual([]);
  });

  it.each([
    "Coverage is about 90%, so most of the code is tested.",
    "最近涨得很明显，上周大约两千人注册，比十月初多了七成左右。",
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
    ["an exact number", "Coverage is 89.3%."],
    ["many numbers", "It went 1184, 1231, 1207, then 1312."],
    ["a long speech", "会话快到期时会自动续期。".repeat(15)],
  ])("rejects speech with %s", (_, speech) => {
    expect(grade({ reply: "spoken" }, [speech])).toHaveLength(1);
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
