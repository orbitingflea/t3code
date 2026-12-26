import { toHtml } from "hast-util-to-html";
import { expect, it } from "vite-plus/test";

import { wordsHast, type WordsHastOptions } from "../markdown/wordsHast";

const BASE_OPTIONS: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: {},
};

it("keeps single tildes in agent text while rendering double-tilde strikethrough", () => {
  const text = "1~3月的数据不完整，建议使用4~9月的数据进行对比。 ~~删除~~";
  expect(toHtml(wordsHast(text, { ...BASE_OPTIONS, agentText: true }))).toBe(
    '<p dir="ltr">1~3月的数据不完整，建议使用4~9月的数据进行对比。 <del>删除</del></p>',
  );
  expect(toHtml(wordsHast(text, BASE_OPTIONS))).toBe(
    '<p dir="ltr">1<del>3月的数据不完整，建议使用4</del>9月的数据进行对比。 <del>删除</del></p>',
  );
});
