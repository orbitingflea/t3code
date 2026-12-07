import { describe, expect, it } from "@effect/vitest";

import { findRepostedReply, mayBeRepost } from "./ChatReplyRepost.ts";

const REPORT = `The migration finished on all three shards. Shard A moved 1.2 million rows in 14 minutes, shard B moved 900 thousand rows in 11 minutes, and shard C moved 2.1 million rows in 25 minutes. No row failed validation. The old tables are still in place and I will drop them after the nightly backup has run, so a rollback stays possible until tomorrow morning. Read traffic already goes to the new tables; write traffic switches when you confirm.`;

const UNRELATED = `I looked at the flaky login test. It fails when the session cookie expires between the two requests, which happens only when the CI machine is slow. The test now freezes the clock before the first request, so the cookie cannot expire. I ran it 200 times in a row without a failure. The same pattern exists in the logout test and the password reset test; I changed those two as well and they pass.`;

const MEDIUM_ZH = `已经定位到问题原因：在 Chat 模式下，每轮回复提示没有说明何时应该原地编辑，而且编辑接口要求必须传入消息编号，导致模型在长对话里更倾向直接把整段内容重新发一遍。`;

const sent = (...texts: ReadonlyArray<string>) => texts.map((text, index) => ({ index, text }));

describe("findRepostedReply", () => {
  it("finds the sent reply behind a draft that fixes wording", () => {
    const draft = REPORT.replace("14 minutes", "15 minutes").replace(
      "No row failed",
      "Zero rows failed",
    );
    expect(findRepostedReply(draft, sent(UNRELATED, REPORT))).toEqual({ index: 1, text: REPORT });
  });

  it("finds the sent reply behind a draft that adds some detail", () => {
    const draft = `${REPORT}\n\nUpdate: the nightly backup has run and the old tables are dropped.`;
    expect(findRepostedReply(draft, sent(REPORT))?.index).toBe(0);
  });

  it("finds the sent reply behind a draft that repeats one part of it", () => {
    const longReply = `${UNRELATED}\n\n${REPORT}`;
    expect(findRepostedReply(REPORT, sent(longReply))?.index).toBe(0);
  });

  it("catches medium-length CJK reposts under script-aware length weighting", () => {
    expect(mayBeRepost(MEDIUM_ZH)).toBe(true);
    const draft = MEDIUM_ZH.replace("没有说明", "没有写清楚").replace(
      "直接把整段内容",
      "直接把全文",
    );
    expect(findRepostedReply(draft, sent(MEDIUM_ZH))?.index).toBe(0);
  });

  it("catches reflowed and Markdown-reformatted replies", () => {
    const plain =
      "Plan for in-place edit governance: 1. Update chatModePrompt.ts to explain the single consistent view rule. 2. Make id optional on chat_reply_edit so omitting it edits the latest reply. 3. Add a repost guard on chat_reply with forceNoEdit.";
    const markdown =
      "## Plan for in-place edit governance\n- **1.** Update `chatModePrompt.ts` to explain the single consistent view rule.\n- **2.** Make `id` optional on `chat_reply_edit` so omitting it edits the latest reply.\n- **3.** Add a repost guard on `chat_reply` with `forceNoEdit`.";
    expect(findRepostedReply(markdown, sent(plain))?.index).toBe(0);
    expect(findRepostedReply(MEDIUM_ZH.replaceAll("，", "，\n"), sent(MEDIUM_ZH))?.index).toBe(0);
  });

  it("picks the sent reply that holds most of the draft", () => {
    const partial = REPORT.slice(0, Math.floor(REPORT.length * 0.7));
    expect(findRepostedReply(REPORT, sent(partial, REPORT, partial))?.index).toBe(1);
  });

  it("passes a draft that is mostly new or only quotes a short earlier reply", () => {
    expect(findRepostedReply(UNRELATED, sent(REPORT))).toBeUndefined();
    expect(findRepostedReply(`${REPORT.slice(0, 150)} ${UNRELATED}`, sent(REPORT))).toBeUndefined();
    expect(findRepostedReply(REPORT, [])).toBeUndefined();
  });

  it("passes short English and Chinese notices even when repeated verbatim", () => {
    const shortEn = "Updated the earlier reply above, please take a look.";
    const shortZh = "已经原地更新了上面的回复，请查看。";
    expect(mayBeRepost(shortEn)).toBe(false);
    expect(mayBeRepost(shortZh)).toBe(false);
    expect(findRepostedReply(shortEn, sent(shortEn))).toBeUndefined();
    expect(findRepostedReply(shortZh, sent(shortZh))).toBeUndefined();
  });

  it("handles replies longer than the 24k-char comparison cap", () => {
    const big = "alpha beta gamma delta epsilon zeta eta theta ".repeat(700);
    expect(big.length).toBeGreaterThan(24_000);
    expect(findRepostedReply(`${big} minor tail tweak`, sent(big))?.index).toBe(0);
  });
});
