import { describe, expect, it } from "vite-plus/test";

import {
  evaluateComplexity,
  INITIAL_COMPLEXITY_STATE,
  type ComplexitySample,
} from "./complexity.ts";
import { rewriteCssUrls } from "./cssUrls.ts";

const BASE_SAMPLE: ComplexitySample = {
  viewportWidth: 1200,
  viewportHeight: 800,
  videoCount: 0,
  videoArea: 0,
  canvasCount: 0,
  canvasArea: 0,
  iframeCount: 0,
  iframeArea: 0,
  mutPerSec: 0,
  nodeCount: 500,
};

describe("rewriteCssUrls", () => {
  it("rewrites url(), @import, and image-set() while skipping comments and content strings", () => {
    const css = [
      `/* url(ignored.png) @import "ignored.css"; */`,
      `@import "theme.css" screen;`,
      `@import url('fonts/base.css');`,
      `.a { content: "url(not-a-url.png)"; background: url(img/bg.png); }`,
      `.b { background-image: image-set("hero@1x.webp" 1x, url("hero@2x.webp") 2x); }`,
      `.c { mask: url(#clip) url(data:image/svg+xml,<svg/>); }`,
    ].join("\n");

    const rewritten = rewriteCssUrls(css, (raw) => {
      if (raw.startsWith("#") || raw.startsWith("data:")) return null;
      return `?u=${encodeURIComponent(`https://example.test/${raw}`)}`;
    });

    expect(rewritten).toContain(`/* url(ignored.png) @import "ignored.css"; */`);
    expect(rewritten).toContain(`content: "url(not-a-url.png)"`);
    expect(rewritten).toContain(`@import "?u=https%3A%2F%2Fexample.test%2Ftheme.css" screen;`);
    expect(rewritten).toContain(`@import url("?u=https%3A%2F%2Fexample.test%2Ffonts%2Fbase.css");`);
    expect(rewritten).toContain(`background: url("?u=https%3A%2F%2Fexample.test%2Fimg%2Fbg.png");`);
    expect(rewritten).toContain(
      `image-set("?u=https%3A%2F%2Fexample.test%2Fhero%401x.webp" 1x, url("?u=https%3A%2F%2Fexample.test%2Fhero%402x.webp") 2x)`,
    );
    expect(rewritten).toContain(`mask: url(#clip) url(data:image/svg+xml,<svg/>);`);
  });
});

describe("evaluateComplexity", () => {
  it("detects hard failures and media/canvas/frame thresholds", () => {
    expect(evaluateComplexity({ ...BASE_SAMPLE, notHtml: true })).toMatchObject({
      mode: "stream",
      reason: "not-html",
    });
    expect(evaluateComplexity({ ...BASE_SAMPLE, nodeCount: 30_001 })).toMatchObject({
      mode: "stream",
      reason: "too-large",
    });
    expect(evaluateComplexity({ ...BASE_SAMPLE, richEditorFocused: true })).toMatchObject({
      mode: "stream",
      reason: "rich-editor",
    });
    expect(evaluateComplexity({ ...BASE_SAMPLE, videoCount: 1, videoArea: 50_000 })).toMatchObject({
      mode: "stream",
      reason: "video",
    });
    expect(
      evaluateComplexity({ ...BASE_SAMPLE, canvasCount: 1, canvasArea: 200_000 }),
    ).toMatchObject({
      mode: "stream",
      reason: "canvas",
    });
    expect(
      evaluateComplexity({ ...BASE_SAMPLE, iframeCount: 1, iframeArea: 300_000 }),
    ).toMatchObject({
      mode: "stream",
      reason: "frame",
    });
    expect(evaluateComplexity(BASE_SAMPLE)).toMatchObject({ mode: "dom" });
  });

  it("applies Schmitt-trigger hysteresis for DOM churn and recovers cleanly", () => {
    // 1 high sample does not trigger churn
    let res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 500 }, INITIAL_COMPLEXITY_STATE);
    expect(res.mode).toBe("dom");

    // 2nd consecutive high sample triggers churn
    res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 520 }, res.nextState);
    expect(res.mode).toBe("stream");
    expect(res.reason).toBe("churn");

    // Clean sample during active interaction does not advance recovery
    res = evaluateComplexity(
      { ...BASE_SAMPLE, mutPerSec: 20, interactionBusy: true },
      res.nextState,
    );
    expect(res.mode).toBe("stream");

    // 3 clean samples still stay in churn; 4th recovers to dom
    for (let i = 0; i < 3; i += 1) {
      res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 40 }, res.nextState);
      expect(res.mode).toBe("stream");
    }
    res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 40 }, res.nextState);
    expect(res.mode).toBe("dom");

    // Single extreme spike (> 1200/s) triggers immediately, and navigation resets immediately
    res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 1300 }, res.nextState);
    expect(res.mode).toBe("stream");
    expect(res.reason).toBe("churn");
    res = evaluateComplexity({ ...BASE_SAMPLE, mutPerSec: 10, navigated: true }, res.nextState);
    expect(res.mode).toBe("dom");
  });
});
