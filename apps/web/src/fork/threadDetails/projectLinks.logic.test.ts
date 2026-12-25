import { describe, expect, it } from "vite-plus/test";

import { classifyProjectLinkTarget, parseProjectLinksFile } from "./projectLinks.logic";

const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("classifyProjectLinkTarget", () => {
  it.each([
    ["docs/design.md", "file", "docs/design.md"],
    ["  ./docs//design.md/  ", "file", "docs/design.md"],
    ["./", "file", "."],
    ["/home/user/notes.md", "file", "/home/user/notes.md"],
    ["/Users/alice/project/README.md", "file", "/Users/alice/project/README.md"],
    ["/work/repo/docs//design.md/", "file", "/work/repo/docs/design.md"],
    ["/tmp/report.txt", "file", "/tmp/report.txt"],
    ["~/docs/plan.md", "file", "~/docs/plan.md"],
    ["C:\\Users\\alice\\notes.md", "file", "C:\\Users\\alice\\notes.md"],
    ["C:/Users/alice/notes.md", "file", "C:/Users/alice/notes.md"],
    ["/port/3000/", "url", "/port/3000/"],
    ["/port/8080/index.html", "url", "/port/8080/index.html"],
    ["/vscode/?folder=/workspace", "url", "/vscode/?folder=/workspace"],
    ["/api/x.json", "url", "/api/x.json"],
    ["/home/", "url", "/home/"],
    ["/home/me/a.md?download=1", "url", "/home/me/a.md?download=1"],
    ["https://example.com/docs?q=1#top", "url", "https://example.com/docs?q=1#top"],
    ["https://example.com/home/user/notes.md", "url", "https://example.com/home/user/notes.md"],
    ["http://localhost:8080", "url", "http://localhost:8080"],
  ])("accepts %j as a %s", (raw, kind, target) => {
    expect(classifyProjectLinkTarget(raw)).toEqual({ ok: true, kind, target });
  });

  it.each([
    ["", "empty_target"],
    ["   ", "empty_target"],
    ["javascript:alert(1)", "unsafe_scheme"],
    ["JaVaScRiPt:alert(1)", "unsafe_scheme"],
    ["java\tscript:alert(1)", "unsafe_scheme"],
    ["./javascript:alert(1)", "unsafe_scheme"],
    ["data:text/html,<h1>x</h1>", "unsafe_scheme"],
    ["file:///etc/passwd", "unsafe_scheme"],
    ["mailto:test@example.com", "unsafe_scheme"],
    ["//evil.com/phish", "invalid_url"],
    ["/\\evil.com", "invalid_url"],
    ["/\t/evil.com", "invalid_url"],
    ["https://", "invalid_url"],
    ["../secret.txt", "invalid_path"],
    ["docs/../../secret.txt", "invalid_path"],
    [".//etc/passwd", "invalid_path"],
    ["~", "invalid_path"],
    ["~/", "invalid_path"],
    ["~alice/notes.md", "invalid_path"],
    ["~/../secret.txt", "invalid_path"],
    ["/home/user/../etc/passwd", "invalid_path"],
    ["C:\\Users\\..\\Windows", "invalid_path"],
    ["\\\\server\\share", "invalid_path"],
  ])("rejects %j as %s", (raw, reason) => {
    expect(classifyProjectLinkTarget(raw)).toEqual({ ok: false, reason });
  });
});

describe("parseProjectLinksFile", () => {
  it("shows safe entries once per target, with derived labels", () => {
    const file = parseProjectLinksFile(
      text({
        links: [
          { label: "Design doc", target: "./docs/design.md" },
          { label: "Duplicate", target: "docs/design.md" },
          { target: "/port/3000/" },
          { target: "https://example.com/" },
          { url: "https://github.com/org/repo" },
          { label: "Home web app", url: "/home/dashboard" },
          { path: "/data/notes.md" },
          { target: "C:\\Users\\alice\\plan.md" },
          { label: "XSS", target: "javascript:alert(1)" },
          { label: "Escape", target: "../etc/passwd" },
          { label: "Mismatch", target: "docs/a.md", kind: "url" },
          { label: "Mismatch", path: "README.md", kind: "url" },
        ],
      }),
    );
    expect(file?.links).toEqual([
      { label: "Design doc", target: "docs/design.md", kind: "file" },
      { label: "/port/3000/", target: "/port/3000/", kind: "url" },
      { label: "example.com", target: "https://example.com/", kind: "url" },
      { label: "github.com/org/repo", target: "https://github.com/org/repo", kind: "url" },
      { label: "Home web app", target: "/home/dashboard", kind: "url" },
      { label: "notes.md", target: "/data/notes.md", kind: "file" },
      { label: "plan.md", target: "C:\\Users\\alice\\plan.md", kind: "file" },
    ]);
  });

  it("treats a missing or blank file as empty and refuses a malformed one", () => {
    expect(parseProjectLinksFile(null)?.links).toEqual([]);
    expect(parseProjectLinksFile("   ")?.links).toEqual([]);
    expect(parseProjectLinksFile("{not json")).toBeNull();
    expect(parseProjectLinksFile(text({ links: "bad" }))).toBeNull();
    expect(parseProjectLinksFile("3")).toBeNull();
  });

  it("changes only the chosen entry and keeps entries it cannot show", () => {
    const kept = [
      { target: "./docs/a.md", icon: "book" },
      { label: "Other copy", target: "docs/a.md" },
      { target: "../other/readme.md" },
      { target: "mailto:team@example.com" },
      "a note",
    ];
    const chosen = { label: "B", target: "docs/b.md", icon: "pen" };
    const file = parseProjectLinksFile(text({ version: 1, links: [...kept, chosen], note: "x" }));
    expect(file?.add(" ./docs/plan.md ", "  Plan  ")).toEqual({
      ok: true,
      contents: text({
        version: 1,
        links: [...kept, chosen, { label: "Plan", target: "docs/plan.md" }],
        note: "x",
      }),
    });
    expect(file?.remove("docs/b.md")).toEqual({
      ok: true,
      contents: text({ version: 1, links: kept, note: "x" }),
    });
    expect(file?.remove("docs/a.md")).toEqual({
      ok: true,
      contents: text({ version: 1, links: [...kept.slice(1), chosen], note: "x" }),
    });
    expect(file?.add("docs/a.md", "")).toEqual({ ok: false, reason: "duplicate_target" });

    const list = [{ target: "notes.md" }];
    expect(parseProjectLinksFile(text(list))?.add("/port/5173/", "")).toEqual({
      ok: true,
      contents: text([...list, { label: "/port/5173/", target: "/port/5173/" }]),
    });
  });

  it("stores the kind of a target that only the workspace root makes a file", () => {
    const added = parseProjectLinksFile(null, "/custom/project")?.add("/custom/project/notes", "");
    expect(added).toEqual({
      ok: true,
      contents: text({
        links: [{ label: "notes", target: "/custom/project/notes", kind: "file" }],
      }),
    });
  });
});
