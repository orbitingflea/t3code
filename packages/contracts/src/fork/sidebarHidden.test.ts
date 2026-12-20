import { assert, describe, it } from "@effect/vitest";

import {
  HIDDEN_THREAD_TAG,
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "./sidebarHidden.ts";

describe("sidebarHidden contracts", () => {
  it("detects t3:hidden on thread objects", () => {
    assert.isFalse(isHiddenThread(null));
    assert.isFalse(isHiddenThread(undefined));
    assert.isFalse(isHiddenThread({}));
    assert.isFalse(isHiddenThread({ tags: [] }));
    assert.isFalse(isHiddenThread({ tags: ["ops"] }));
    assert.isTrue(isHiddenThread({ tags: [HIDDEN_THREAD_TAG] }));
    assert.isTrue(isHiddenThread({ tags: ["ops", HIDDEN_THREAD_TAG] }));
  });

  it("adds t3:hidden idempotently while preserving other tags", () => {
    assert.deepEqual(withHiddenThreadTag(undefined), [HIDDEN_THREAD_TAG]);
    assert.deepEqual(withHiddenThreadTag([]), [HIDDEN_THREAD_TAG]);
    assert.deepEqual(withHiddenThreadTag(["ops"]), ["ops", HIDDEN_THREAD_TAG]);
    const existing = ["ops", HIDDEN_THREAD_TAG] as const;
    assert.strictEqual(withHiddenThreadTag(existing), existing);
  });

  it("removes t3:hidden while preserving other tags", () => {
    assert.deepEqual(withoutHiddenThreadTag(undefined), []);
    assert.deepEqual(withoutHiddenThreadTag([]), []);
    assert.deepEqual(withoutHiddenThreadTag([HIDDEN_THREAD_TAG]), []);
    assert.deepEqual(withoutHiddenThreadTag(["custom", HIDDEN_THREAD_TAG, "ops"]), [
      "custom",
      "ops",
    ]);
    const untouched = ["ops"] as const;
    assert.strictEqual(withoutHiddenThreadTag(untouched), untouched);
  });
});
