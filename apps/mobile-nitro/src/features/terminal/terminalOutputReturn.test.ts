import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveTerminalOutputReturnPopCount } from "./terminalOutputReturn.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");
const THREAD_2 = ThreadId.make("thread-2");

describe("resolveTerminalOutputReturnPopCount", () => {
  it("pops past read-only ThreadFiles and ThreadTerminal routes back to the matching Thread", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 4,
          routes: [
            { name: "Home" },
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadFiles", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminal", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(3);

    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 4,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadFiles", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadFile", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminal", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(4);
  });

  it("preserves intermediate editor screens with unsaved input instead of popping past them", () => {
    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 4,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadReview", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadReviewComment" },
            { name: "ThreadTerminal", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(2);

    expect(
      resolveTerminalOutputReturnPopCount(
        {
          index: 3,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "GitCommit" },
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
          index: 3,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "McpApp" },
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
          index: 4,
          routes: [
            { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_1 } },
            { name: "GitOverview" },
            { name: "GitBranches" },
            { name: "ThreadTerminal" },
            { name: "ThreadTerminalOutput" },
          ],
        },
        { environmentId: ENV_A, threadId: THREAD_1 },
      ),
    ).toBe(2);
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

  it("does not pop across a different Thread route", () => {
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
    ).toBe(2);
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
