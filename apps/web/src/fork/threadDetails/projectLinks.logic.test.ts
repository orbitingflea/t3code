import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_LINKS_FILE_PATH,
  appendProjectQuickOpenLink,
  classifyProjectQuickOpenLinkTarget,
  deriveProjectQuickOpenLinkLabel,
  parseProjectLinksFile,
  removeProjectQuickOpenLink,
  serializeProjectLinksFile,
} from "./projectLinks.logic";
import { getProjectLinksCopy, resolveProjectLinksLocale } from "./projectLinksCopy";

describe("project quick-open links logic", () => {
  it("classifies workspace-relative file paths, same-origin paths, and http(s) URLs", () => {
    expect(PROJECT_LINKS_FILE_PATH).toBe(".t3/links.json");

    expect(classifyProjectQuickOpenLinkTarget("docs/design.md")).toEqual({
      ok: true,
      kind: "file",
      target: "docs/design.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("  ./docs//design.md/  ")).toEqual({
      ok: true,
      kind: "file",
      target: "docs/design.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("./")).toEqual({
      ok: true,
      kind: "file",
      target: ".",
    });
    expect(classifyProjectQuickOpenLinkTarget("/port/3000/")).toEqual({
      ok: true,
      kind: "url",
      target: "/port/3000/",
    });
    expect(classifyProjectQuickOpenLinkTarget("/vscode/?folder=/workspace")).toEqual({
      ok: true,
      kind: "url",
      target: "/vscode/?folder=/workspace",
    });
    expect(classifyProjectQuickOpenLinkTarget("https://example.com/docs?q=1#top")).toEqual({
      ok: true,
      kind: "url",
      target: "https://example.com/docs?q=1#top",
    });
    expect(classifyProjectQuickOpenLinkTarget("http://localhost:8080")).toEqual({
      ok: true,
      kind: "url",
      target: "http://localhost:8080",
    });
  });

  it("rejects unsafe schemes, protocol-relative URLs, control chars, and path traversal", () => {
    expect(classifyProjectQuickOpenLinkTarget("")).toEqual({ ok: false, reason: "empty_target" });
    expect(classifyProjectQuickOpenLinkTarget("   ")).toEqual({
      ok: false,
      reason: "empty_target",
    });
    expect(classifyProjectQuickOpenLinkTarget("javascript:alert(1)")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("JaVaScRiPt:alert(1)")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("java\tscript:alert(1)")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("data:text/html,<h1>x</h1>")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("vbscript:msgbox(1)")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("file:///etc/passwd")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("ftp://example.com")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("mailto:test@example.com")).toEqual({
      ok: false,
      reason: "unsafe_scheme",
    });
    expect(classifyProjectQuickOpenLinkTarget("//evil.com/phish")).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    expect(classifyProjectQuickOpenLinkTarget("/\\evil.com")).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    expect(classifyProjectQuickOpenLinkTarget("https://")).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    expect(classifyProjectQuickOpenLinkTarget("../secret.txt")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("docs/../../secret.txt")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget(".//etc/passwd")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("~")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("~/")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("~alice/notes.md")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("~/../secret.txt")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("/home/user/../etc/passwd")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("C:\\Users\\..\\Windows")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
    expect(classifyProjectQuickOpenLinkTarget("\\\\server\\share")).toEqual({
      ok: false,
      reason: "invalid_path",
    });
  });

  it("derives readable default labels for files, same-origin paths, and URLs", () => {
    expect(deriveProjectQuickOpenLinkLabel("docs/design.md", "file")).toBe("design.md");
    expect(deriveProjectQuickOpenLinkLabel(".", "file")).toBe(".");
    expect(deriveProjectQuickOpenLinkLabel("/port/3000/", "url")).toBe("/port/3000/");
    expect(deriveProjectQuickOpenLinkLabel("https://example.com/", "url")).toBe("example.com");
    expect(deriveProjectQuickOpenLinkLabel("https://github.com/org/repo", "url")).toBe(
      "github.com/org/repo",
    );
  });

  it("parses .t3/links.json, filters unsafe entries, deduplicates, and preserves extra keys", () => {
    expect(parseProjectLinksFile(null)).toEqual({
      status: "missing",
      links: [],
      extraFields: null,
    });
    expect(parseProjectLinksFile("   ")).toEqual({
      status: "missing",
      links: [],
      extraFields: null,
    });
    expect(parseProjectLinksFile("{not json")).toEqual({
      status: "invalid",
      links: [],
      extraFields: null,
    });
    expect(parseProjectLinksFile(JSON.stringify({ links: "bad" }))).toEqual({
      status: "invalid",
      links: [],
      extraFields: null,
    });

    const parsed = parseProjectLinksFile(
      JSON.stringify({
        $schema: "https://example.com/links.schema.json",
        links: [
          { label: "Design doc", target: "./docs/design.md" },
          { label: "Duplicate", target: "docs/design.md" },
          { target: "/port/3000/" },
          { label: "External", url: "https://example.com/docs" },
          { label: "Readme", path: "README.md" },
          { label: "XSS", target: "javascript:alert(1)" },
          { label: "Escape", target: "../etc/passwd" },
          { label: "Mismatch", target: "docs/a.md", kind: "url" },
          { label: "ProtoRel", target: "//evil.com" },
        ],
      }),
    );

    expect(parsed).toEqual({
      status: "valid",
      extraFields: { $schema: "https://example.com/links.schema.json" },
      links: [
        { label: "Design doc", target: "docs/design.md", kind: "file" },
        { label: "/port/3000/", target: "/port/3000/", kind: "url" },
        { label: "External", target: "https://example.com/docs", kind: "url" },
        { label: "Readme", target: "README.md", kind: "file" },
      ],
    });

    // Also supports bare JSON array files authored by hand.
    const fromArray = parseProjectLinksFile(
      JSON.stringify([{ label: "Notes", target: "notes.md" }]),
    );
    expect(fromArray).toEqual({
      status: "valid",
      extraFields: null,
      links: [{ label: "Notes", target: "notes.md", kind: "file" }],
    });
  });

  it("appends, removes, and serializes links cleanly", () => {
    const first = appendProjectQuickOpenLink([], {
      target: "./docs/plan.md",
      label: "  Plan  ",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.links).toEqual([{ label: "Plan", target: "docs/plan.md", kind: "file" }]);

    const duplicate = appendProjectQuickOpenLink(first.links, { target: "docs/plan.md" });
    expect(duplicate).toEqual({ ok: false, reason: "duplicate_target" });

    const second = appendProjectQuickOpenLink(first.links, { target: "/port/5173/" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.links).toEqual([
      { label: "Plan", target: "docs/plan.md", kind: "file" },
      { label: "/port/5173/", target: "/port/5173/", kind: "url" },
    ]);

    const serialized = serializeProjectLinksFile(second.links, { version: 1 });
    expect(serialized).toBe(
      `${JSON.stringify(
        {
          version: 1,
          links: [
            { label: "Plan", target: "docs/plan.md" },
            { label: "/port/5173/", target: "/port/5173/" },
          ],
        },
        null,
        2,
      )}\n`,
    );

    expect(removeProjectQuickOpenLink(second.links, "docs/plan.md")).toEqual([
      { label: "/port/5173/", target: "/port/5173/", kind: "url" },
    ]);
  });

  it("resolves EN/ZH bilingual copy by active locale", () => {
    expect(resolveProjectLinksLocale("en")).toBe("en");
    expect(resolveProjectLinksLocale("zh-CN")).toBe("zh");
    expect(resolveProjectLinksLocale("zh")).toBe("zh");

    const en = getProjectLinksCopy("en");
    expect(en.addLink).toBe("Add link");
    expect(en.removeLinkAria("Plan")).toBe("Remove Plan");
    expect(en.validationError("unsafe_scheme")).toContain("http(s)");

    const zh = getProjectLinksCopy("zh-CN");
    expect(zh.addLink).toBe("添加链接");
    expect(zh.removeLinkAria("计划")).toBe("移除 计划");
    expect(zh.validationError("unsafe_scheme")).toContain("http(s)");
  });

  it("classifies absolute host, home, and Windows file paths as files while keeping same-origin web paths as URLs", () => {
    expect(classifyProjectQuickOpenLinkTarget("/home/user/notes.md")).toEqual({
      ok: true,
      kind: "file",
      target: "/home/user/notes.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("/Users/alice/project/README.md")).toEqual({
      ok: true,
      kind: "file",
      target: "/Users/alice/project/README.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("/work/repo/docs//design.md/")).toEqual({
      ok: true,
      kind: "file",
      target: "/work/repo/docs/design.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("/tmp/report.txt")).toEqual({
      ok: true,
      kind: "file",
      target: "/tmp/report.txt",
    });
    expect(classifyProjectQuickOpenLinkTarget("~/docs/plan.md")).toEqual({
      ok: true,
      kind: "file",
      target: "~/docs/plan.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("C:\\Users\\alice\\notes.md")).toEqual({
      ok: true,
      kind: "file",
      target: "C:\\Users\\alice\\notes.md",
    });
    expect(classifyProjectQuickOpenLinkTarget("C:/Users/alice/notes.md")).toEqual({
      ok: true,
      kind: "file",
      target: "C:/Users/alice/notes.md",
    });

    expect(deriveProjectQuickOpenLinkLabel("/home/user/notes.md", "file")).toBe("notes.md");
    expect(deriveProjectQuickOpenLinkLabel("~/docs/plan.md", "file")).toBe("plan.md");
    expect(deriveProjectQuickOpenLinkLabel("C:\\Users\\alice\\notes.md", "file")).toBe("notes.md");

    for (const url of [
      "/port/3000/",
      "/port/8080/index.html",
      "/vscode/?folder=/workspace",
      "/api/x.json",
      "/assets/index.js",
      "/chat/",
      "/home/",
      "/home/me/a.md?download=1",
      "https://example.com/home/user/notes.md",
    ]) {
      expect(classifyProjectQuickOpenLinkTarget(url), url).toEqual({
        ok: true,
        kind: "url",
        target: url,
      });
    }

    // Paths inside a custom cwd root classify as files and preserve explicit kind on serialize.
    const customCwd = appendProjectQuickOpenLink(
      [],
      { target: "/custom/project/notes" },
      { cwd: "/custom/project" },
    );
    expect(customCwd).toEqual({
      ok: true,
      link: { label: "notes", target: "/custom/project/notes", kind: "file" },
      links: [{ label: "notes", target: "/custom/project/notes", kind: "file" }],
    });
    if (customCwd.ok) {
      const roundTripped = parseProjectLinksFile(serializeProjectLinksFile(customCwd.links));
      expect(roundTripped.links).toEqual(customCwd.links);
    }

    // Explicit path/url/kind fields in .t3/links.json disambiguate non-standard leading-slash targets.
    const disambiguated = parseProjectLinksFile(
      JSON.stringify({
        links: [
          { label: "Custom file", path: "/data/notes.md" },
          { label: "Home web app", url: "/home/dashboard" },
          { label: "Invalid mismatch", path: "README.md", kind: "url" },
        ],
      }),
    );
    expect(disambiguated.links).toEqual([
      { label: "Custom file", target: "/data/notes.md", kind: "file" },
      { label: "Home web app", target: "/home/dashboard", kind: "url" },
    ]);
    expect(parseProjectLinksFile(serializeProjectLinksFile(disambiguated.links)).links).toEqual(
      disambiguated.links,
    );
  });
});
