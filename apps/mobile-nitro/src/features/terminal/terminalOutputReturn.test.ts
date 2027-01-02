import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveTerminalOutputReturnPopCount } from "./terminalOutputReturn.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");
const THREAD_2 = ThreadId.make("thread-2");

describe("resolveTerminalOutputReturnPopCount", () => {
  it("pops past intermediate Files and ThreadTerminal routes back to the matching Thread", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 4,
          routes: [
            { name: "Home" },
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "Files", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminal", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(3);
  });

  it("pops 2 routes for full-screen terminal directly over Thread and 1 for inspector", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 2,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminal" },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(2);

    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 1,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(1);
  });

  it("matches both environmentId and threadId and prefers the nearest Thread below index", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 4,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "Thread", params: { environmentId: ENV_B, threadId: THREAD_1 } },
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_2 } },
            { name: "ThreadTerminal" },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(4);
  });

  it("falls back to popping past ThreadTerminal or 1 route when no matching Thread is present", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 2,
          routes: [{ name: "Home" }, { name: "ThreadTerminal" }, { name: "ThreadTerminalOutput" }],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(2);

    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 1,
          routes: [{ name: "ThreadTerminal" }, { name: "ThreadTerminalOutput" }],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(1);
  });
});
