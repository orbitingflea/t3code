import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import {
  formatAnytaskThreadStatusPrefix,
  resolveAnytaskThreadStatusPrefix,
  resolveDisplayAnytaskState,
} from "./anytaskThreadStatus.ts";

describe("anytaskThreadStatus", () => {
  it("resolves single-code-point emoji prefixes for active and completed states only", () => {
    const rollup = {
      "thread-blocked": "blocked",
      "thread-progress": "in_progress",
      "thread-done": "done",
      "thread-todo": "todo",
    } as const;

    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-blocked"))).toBe("blocked");
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-progress"))).toBe(
      "in_progress",
    );
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-done"))).toBe("done");
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-todo"))).toBeNull();
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("thread-missing"))).toBeNull();
    expect(resolveDisplayAnytaskState(rollup, ThreadId.make("toString"))).toBeNull();

    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-blocked"))).toBe(
      "\u{1f514} ",
    );
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-progress"))).toBe(
      "\u23e9 ",
    );
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-done"))).toBe("\u2705 ");
    expect(resolveAnytaskThreadStatusPrefix(rollup, ThreadId.make("thread-todo"))).toBeNull();
    expect(formatAnytaskThreadStatusPrefix(null)).toBeNull();
  });
});
