import type { FilesystemEntryMetadata } from "@t3tools/contracts/filesystem";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveFileLinkExistenceState,
  resolveLiteralMetadataPath,
  shouldRenderFileLinkChip,
  workspaceFallbackLookupQuery,
} from "./fileLinkExistence";

const FILE_META: FilesystemEntryMetadata = { kind: "file", byteLength: 42 };
const DIR_META: FilesystemEntryMetadata = { kind: "directory" };
const EMPTY_SEARCH: ProjectSearchEntriesResult = { entries: [], truncated: false };

describe("resolveFileLinkExistenceState", () => {
  it("returns uncheckable when checking is disabled or metadata atom is unavailable", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: false,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("uncheckable");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: null,
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("uncheckable");
  });

  it("returns checking while literal metadata is initial", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.initial(true),
        workspaceLookupPath: "missing.ts",
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("checking");
  });

  it("returns exists for files and directories", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(FILE_META),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("exists");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(DIR_META),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("exists");
  });

  it("falls back to uncheckable on metadata failure unless previous success existed", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.failure(Cause.fail(new Error("boom"))),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("uncheckable");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.failure(Cause.fail(new Error("boom")), {
          previousSuccess: Option.some(AsyncResult.success(FILE_META)),
        }),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("exists");
  });

  it("returns missing directly when literal stat misses and no workspace lookup applies", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: null,
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("missing");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: "./missing.ts",
        cwd: "/workspace",
        fallbackSearchResult: null,
      }),
    ).toBe("missing");
  });

  it("uses fallback workspace search when literal stat misses for lookup-eligible paths", () => {
    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: "ChatMarkdown.tsx",
        cwd: "/workspace",
        fallbackSearchResult: AsyncResult.initial(true),
      }),
    ).toBe("checking");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: "ChatMarkdown.tsx",
        cwd: "/workspace",
        fallbackSearchResult: AsyncResult.success({
          entries: [{ path: "apps/web/src/components/ChatMarkdown.tsx", kind: "file" }],
          truncated: false,
        }),
      }),
    ).toBe("exists");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: "ChatMarkdown.tsx",
        cwd: "/workspace",
        fallbackSearchResult: AsyncResult.success(EMPTY_SEARCH),
      }),
    ).toBe("missing");

    expect(
      resolveFileLinkExistenceState({
        canCheck: true,
        metadataResult: AsyncResult.success(null),
        workspaceLookupPath: "ChatMarkdown.tsx",
        cwd: "/workspace",
        fallbackSearchResult: AsyncResult.failure(Cause.fail(new Error("rpc failed"))),
      }),
    ).toBe("uncheckable");
  });
});

describe("shouldRenderFileLinkChip", () => {
  it("only renders chips for exists and uncheckable states", () => {
    expect(shouldRenderFileLinkChip("exists")).toBe(true);
    expect(shouldRenderFileLinkChip("uncheckable")).toBe(true);
    expect(shouldRenderFileLinkChip("checking")).toBe(false);
    expect(shouldRenderFileLinkChip("missing")).toBe(false);
  });
});

describe("workspaceFallbackLookupQuery", () => {
  it("returns null for non-lookup paths and overly long queries", () => {
    expect(workspaceFallbackLookupQuery(null, "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery("foo.ts", undefined)).toBeNull();
    expect(workspaceFallbackLookupQuery("foo.ts", "   ")).toBeNull();
    expect(workspaceFallbackLookupQuery("./foo.ts", "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery("../foo.ts", "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery("/abs/foo.ts", "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery("~/foo.ts", "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery("dir/", "/workspace")).toBeNull();
    expect(workspaceFallbackLookupQuery(`${"a".repeat(257)}.ts`, "/workspace")).toBeNull();
  });

  it("returns normalized queries for bare and relative paths", () => {
    expect(workspaceFallbackLookupQuery("foo.ts", "/workspace")).toBe("foo.ts");
    expect(workspaceFallbackLookupQuery("src/foo.ts", "/workspace")).toBe("src/foo.ts");
    expect(workspaceFallbackLookupQuery("web/src/foo.ts", "/repo/apps/web")).toBe("src/foo.ts");
  });
});

describe("resolveLiteralMetadataPath", () => {
  it.each([
    ["report:42", "/workspace", "/workspace/report:42"],
    ["./report:42", "/workspace", "/workspace/report:42"],
    ["/workspace/report:42", undefined, "/workspace/report:42"],
    ["~/notes.md", "/workspace", "~/notes.md"],
    ["file:///workspace/docs/a%20b.md", "/workspace", "/workspace/docs/a b.md"],
  ])("resolves %s in %s to %s", (path, cwd, expected) => {
    expect(resolveLiteralMetadataPath(path, cwd)).toBe(expected);
  });
});
