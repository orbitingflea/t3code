import { describe, expect, it } from "@effect/vitest";

import {
  formatToolCallInvalidParams,
  MAX_PROXY_SCHEMA_BYTES,
  normalizeToken,
  parseToolCallRequest,
  searchTools,
  stripT3McpServerPrefix,
  suggestTools,
  type DiscoverableTool,
} from "./mcpToolDiscovery.ts";

const CATALOG: ReadonlyArray<DiscoverableTool> = [
  {
    name: "delegate_task",
    description: "Start one child agent with task.",
    inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
  },
  {
    name: "schedule_task",
    description: "Schedule a task with interval, fixed time, once, or webhook trigger.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
  },
  {
    name: "t3_thread_read",
    description: "Read any thread by id with messages, trace, or activity view.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" }, view: { type: "string" } },
      required: ["threadId"],
    },
  },
  {
    name: "t3_thread_list",
    description: "List threads newest first by project.",
    inputSchema: { type: "object", properties: { allProjects: { type: "boolean" } } },
  },
  {
    name: "t3_thread_send",
    description: "Message a thread whose modes are within yours.",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
  },
  {
    name: "t3_thread_send_attachments",
    description: "Send attachments to a thread.",
    inputSchema: { type: "object", properties: { attachments: { type: "array" } } },
  },
  {
    name: "t3_attachment_prepare_upload",
    description: "POST the file bytes to uploadUrl, then send with attachmentId.",
    inputSchema: { type: "object", properties: { upload: { type: "object" } } },
  },
  {
    name: "t3_attachment_discard",
    description: "Discard a pending upload (not a sent attachment).",
    inputSchema: { type: "object", properties: { attachmentId: { type: "string" } } },
  },
  {
    name: "t3_worktree_handoff",
    description: "Move this thread to a new git worktree and branch.",
    inputSchema: { type: "object", properties: { branch: { type: "string" } } },
  },
  {
    name: "t3_worktree_status",
    description: "Report this thread's worktree path and branch.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "t3_worktree_list",
    description: "List branch refs and checkout paths for a workspace.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
  {
    name: "t3_project_create",
    description: "Register a project folder.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  {
    name: "t3_project_read",
    description: "Read one project: workspace and saved scripts.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "preview_open",
    description: "Open a preview tab in this thread and show it in the browser.",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
  },
  {
    name: "preview_snapshot",
    description: "Inspect page state, elements, and screenshot size.",
    inputSchema: { type: "object", properties: { includeImage: { type: "boolean" } } },
  },
  {
    name: "device_list",
    description: "List iOS Simulators and Android Emulators on every device host.",
    inputSchema: { type: "object", properties: { hostId: { type: "string" } } },
  },
  {
    name: "device_open",
    description: "Open a simulator or emulator for this thread.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } } },
  },
  {
    name: "device_screenshot",
    description: "Get a PNG of an open device screen.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "device_close",
    description: "Remove a device from this thread.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "html_preview",
    description: "Check HTML before html_render.",
    inputSchema: { type: "object", properties: { html: { type: "string" } } },
  },
  {
    name: "html_render",
    description: "Show a finished HTML chart, diagram, or mockup inline.",
    inputSchema: { type: "object", properties: { html: { type: "string" } } },
  },
  {
    name: "request_secret",
    description: "Ask for secrets in a private card.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  {
    name: "t3_environment_links",
    description: "List linked environments and whether each answers now.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "link_pull_request",
    description: "Link a PR to this thread.",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
  },
  {
    name: "link_pull_requests",
    description: "Link several PRs to a thread.",
    inputSchema: { type: "object", properties: { urls: { type: "array" } } },
  },
  {
    name: "read_pull_request_guide",
    description: "Read the stored PR guide and run state.",
    inputSchema: { type: "object", properties: { number: { type: "integer" } } },
  },
  {
    name: "pull_request_read",
    description: "Read a pull request body, checks, and conversation.",
    inputSchema: { type: "object", properties: { number: { type: "integer" } } },
  },
  {
    name: "pull_request_create",
    description: "Create a pull request for the current branch.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  {
    name: "pull_request_merge",
    description: "Merge a pull request.",
    inputSchema: { type: "object", properties: { number: { type: "integer" } } },
  },
  {
    name: "t3_environment_read",
    description: "Read this server's identity, preferences, and machine load.",
    inputSchema: { type: "object", properties: {} },
  },
];

describe("stripT3McpServerPrefix", () => {
  it("strips Antigravity, Claude, and ACP prefixes for t3-code", () => {
    expect(stripT3McpServerPrefix("mcp_t3-code_t3_thread_read")).toBe("t3_thread_read");
    expect(stripT3McpServerPrefix("mcp__t3-code__pull_request_merge")).toBe("pull_request_merge");
    expect(stripT3McpServerPrefix("mcp__t3_code__device_open")).toBe("device_open");
    expect(stripT3McpServerPrefix("t3-code:preview_open")).toBe("preview_open");
    expect(stripT3McpServerPrefix("@t3-code/schedule_task")).toBe("schedule_task");
    expect(stripT3McpServerPrefix("t3_thread_read")).toBe("t3_thread_read");
    expect(stripT3McpServerPrefix("mcp_t3-code_")).toBe("mcp_t3-code_");
  });
});

describe("normalizeToken", () => {
  it("normalizes common plurals while keeping words ending in ss/us/is/as intact", () => {
    expect(normalizeToken("worktrees")).toBe("worktree");
    expect(normalizeToken("attachments")).toBe("attachment");
    expect(normalizeToken("devices")).toBe("device");
    expect(normalizeToken("projects")).toBe("project");
    expect(normalizeToken("threads")).toBe("thread");
    expect(normalizeToken("prs")).toBe("pr");
    expect(normalizeToken("queries")).toBe("query");
    expect(normalizeToken("watches")).toBe("watch");
    expect(normalizeToken("status")).toBe("status");
    expect(normalizeToken("access")).toBe("access");
    expect(normalizeToken("canvas")).toBe("canvas");
    expect(normalizeToken("this")).toBe("this");
  });
});

describe("searchTools", () => {
  it("finds all matching tools for plural queries advertised in tool_search description", () => {
    expect(
      searchTools(CATALOG, "worktrees")
        .tools.map((t) => t.name)
        .slice(0, 3),
    ).toEqual(["t3_worktree_handoff", "t3_worktree_list", "t3_worktree_status"]);

    expect(
      searchTools(CATALOG, "attachments")
        .tools.map((t) => t.name)
        .slice(0, 3),
    ).toEqual(
      expect.arrayContaining([
        "t3_attachment_discard",
        "t3_attachment_prepare_upload",
        "t3_thread_send_attachments",
      ]),
    );

    expect(searchTools(CATALOG, "devices").tools.map((t) => t.name)).toEqual([
      "device_close",
      "device_list",
      "device_open",
      "device_screenshot",
    ]);

    expect(
      searchTools(CATALOG, "projects")
        .tools.map((t) => t.name)
        .slice(0, 2),
    ).toEqual(["t3_project_create", "t3_project_read"]);

    expect(
      searchTools(CATALOG, "pull requests")
        .tools.map((t) => t.name)
        .slice(0, 3),
    ).toEqual(["pull_request_create", "pull_request_merge", "pull_request_read"]);
  });

  it("handles camelCase, reversed words, wildcards, and harness-prefixed names", () => {
    expect(searchTools(CATALOG, "threadRead").tools[0]?.name).toBe("t3_thread_read");
    expect(searchTools(CATALOG, "create_pull_request").tools[0]?.name).toBe("pull_request_create");
    expect(searchTools(CATALOG, "mcp_t3-code_t3_thread_read").tools[0]?.name).toBe(
      "t3_thread_read",
    );
    expect(
      searchTools(CATALOG, "t3_thread_*")
        .tools.map((t) => t.name)
        .slice(0, 4),
    ).toEqual(["t3_thread_list", "t3_thread_read", "t3_thread_send", "t3_thread_send_attachments"]);
  });

  it("resolves domain synonyms without short-substring false positives", () => {
    const prMatches = searchTools(CATALOG, "pr").tools.map((t) => t.name);
    expect(prMatches.slice(0, 3)).toEqual([
      "pull_request_create",
      "pull_request_merge",
      "pull_request_read",
    ]);
    expect(prMatches).not.toContain("preview_open");
    expect(prMatches).not.toContain("t3_project_create");
    expect(prMatches).not.toContain("t3_attachment_prepare_upload");

    expect(searchTools(CATALOG, "merge pr").tools[0]?.name).toBe("pull_request_merge");
    expect(searchTools(CATALOG, "browser snapshot").tools[0]?.name).toBe("preview_snapshot");
    expect(searchTools(CATALOG, "phone screenshot").tools[0]?.name).toBe("device_screenshot");
    expect(searchTools(CATALOG, "remind me tomorrow").tools.map((t) => t.name)).toEqual([
      "schedule_task",
    ]);
    expect(searchTools(CATALOG, "cron").tools.map((t) => t.name)).toEqual(["schedule_task"]);
  });

  it("ignores English stopwords so natural-language queries do not match unrelated tools", () => {
    const names = searchTools(CATALOG, "pull requests and guides").tools.map((t) => t.name);
    expect(names).toContain("read_pull_request_guide");
    expect(names).toContain("pull_request_read");
    expect(names).not.toContain("preview_open");
    expect(names).not.toContain("t3_worktree_list");
  });

  it("handles Object.prototype property names without throwing", () => {
    for (const query of ["constructors", "constructor", "toString", "valueOf", "__proto__"]) {
      expect(searchTools(CATALOG, query).tools).toEqual([]);
    }
  });

  it("returns only exact matches on exact-name queries and does not match unrelated tools on shared t3 prefix", () => {
    expect(searchTools(CATALOG, "t3_thread_read").tools.map((t) => t.name)).toEqual([
      "t3_thread_read",
    ]);
    expect(searchTools(CATALOG, "mcp_t3-code_t3_thread_read").tools.map((t) => t.name)).toEqual([
      "t3_thread_read",
    ]);
    expect(
      searchTools(CATALOG, "pull_request_create pull_request_merge").tools.map((t) => t.name),
    ).toEqual(["pull_request_create", "pull_request_merge"]);
    expect(searchTools(CATALOG, "t3_nonexistent").tools).toEqual([]);
  });

  it("produces deterministic ordering independent of input registration order", () => {
    const forward = searchTools(CATALOG, "thread").tools.map((t) => t.name);
    const reversed = searchTools([...CATALOG].reverse(), "thread").tools.map((t) => t.name);
    expect(reversed).toEqual(forward);
  });

  it("keeps full deferred-proxy output including notices within the byte budget and reports omitted schemas", () => {
    const bulkyTools: Array<DiscoverableTool> = Array.from({ length: 6 }, (_, index) => ({
      name: `t3_sample_tool_${index}`,
      description: `Sample tool ${index} for budget verification.`,
      inputSchema: {
        type: "object",
        properties: {
          payload: { type: "string", description: "a".repeat(2_300) },
        },
      },
    }));

    const output = searchTools(bulkyTools, "sample", {
      includeSchemas: true,
      maxBytes: MAX_PROXY_SCHEMA_BYTES,
    });
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(
      MAX_PROXY_SCHEMA_BYTES,
    );
    expect(output.tools.some((t) => t.inputSchema !== undefined)).toBe(true);
    expect(output.tools.some((t) => t.inputSchema === undefined)).toBe(true);
    expect(output.notice).toContain("Omitted inputSchema for");
    expect(output.notice).toContain("exact tool name");
  });

  it("stays within maxBytes when stopping early adds an omitted-tools notice", () => {
    const tightTools: Array<DiscoverableTool> = Array.from({ length: 5 }, (_, index) => ({
      name: `t3_tight_${index}`,
      description: "d".repeat(220),
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    }));
    const output = searchTools(tightTools, "tight", {
      includeSchemas: true,
      maxBytes: 1_200,
    });
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(1_200);
    expect(output.tools.length).toBeGreaterThan(0);
    expect(output.tools.length).toBeLessThan(5);
    expect(output.notice).toContain("omitted");
  });

  it("reports an oversized single-tool schema without suggesting another exact-name search and bounds fallback size", () => {
    const singleHuge: ReadonlyArray<DiscoverableTool> = [
      {
        name: "t3_single_huge",
        description: "d".repeat(600),
        inputSchema: { type: "object", properties: { blob: { description: "x".repeat(9_000) } } },
      },
    ];
    const exact = searchTools(singleHuge, "t3_single_huge", {
      includeSchemas: true,
      maxBytes: 350,
    });
    expect(Buffer.byteLength(JSON.stringify(exact), "utf8")).toBeLessThanOrEqual(350);
    expect(exact.tools).toHaveLength(1);
    expect(exact.tools[0]?.inputSchema).toBeUndefined();
    expect(exact.notice).toBe(
      "Omitted inputSchema for 1 tool because it exceeds the response budget.",
    );
  });
});

describe("parseToolCallRequest", () => {
  const formatUnknown = (unknown: ReadonlyArray<string>, accepted: string) =>
    `Unknown argument ${unknown.join(", ")}. Accepted arguments: ${accepted}.`;

  it("accepts omitted, null, plain object, and JSON-stringified object arguments", () => {
    expect(parseToolCallRequest({ name: "t3_environment_read" }, CATALOG, formatUnknown)).toEqual({
      ok: true,
      name: "t3_environment_read",
      arguments: {},
    });
    expect(
      parseToolCallRequest(
        { name: "t3_environment_read", arguments: null },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: true,
      name: "t3_environment_read",
      arguments: {},
    });
    expect(
      parseToolCallRequest(
        {
          name: "t3_thread_read",
          arguments: JSON.stringify({ threadId: "t1", toolSummary: "Read thread" }),
        },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: true,
      name: "t3_thread_read",
      arguments: { threadId: "t1" },
    });
  });

  it("normalizes T3 MCP server prefixes for enabled tools and blocks meta tools", () => {
    expect(
      parseToolCallRequest(
        { name: "mcp_t3-code_t3_thread_read", arguments: { threadId: "t1" } },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: true,
      name: "t3_thread_read",
      arguments: { threadId: "t1" },
    });

    expect(
      parseToolCallRequest(
        { name: "mcp_t3-code_tool_call", arguments: {} },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: false,
      message: "Cannot invoke 'tool_call' via tool_call.",
    });

    expect(
      parseToolCallRequest(
        { name: "mcp_t3-code_hidden_tool", arguments: {} },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: true,
      name: "mcp_t3-code_hidden_tool",
      arguments: {},
    });
  });

  it("rejects non-object arguments, invalid JSON strings, and unknown top-level keys", () => {
    for (const bad of ["[]", "{invalid", "42", [1], 123, true]) {
      expect(
        parseToolCallRequest({ name: "t3_thread_read", arguments: bad }, CATALOG, formatUnknown),
      ).toEqual({
        ok: false,
        message: "arguments must be a JSON object.",
      });
    }
    expect(
      parseToolCallRequest({ name: "t3_thread_read", args: {} }, CATALOG, formatUnknown),
    ).toEqual({
      ok: false,
      message: "Unknown argument args. Accepted arguments: name, arguments.",
    });
  });
});

describe("formatToolCallInvalidParams", () => {
  it("suggests matching enabled tools on not-found errors without leaking disabled tools", () => {
    const recovery = formatToolCallInvalidParams(
      "pull_request_get",
      "Tool 'pull_request_get' not found",
      CATALOG,
    );
    expect(recovery).toEqual({
      kind: "not_found",
      message: expect.stringContaining("Tool 'pull_request_get' not found. Did you mean:"),
    });
    if (recovery.kind === "not_found") {
      expect(recovery.message).toContain("pull_request_read");
      expect(recovery.message).toContain("tool_search");
    }

    const noMatches = formatToolCallInvalidParams(
      "completely_unrelated_xyz",
      "Tool 'completely_unrelated_xyz' not found",
      CATALOG,
    );
    expect(noMatches).toEqual({
      kind: "not_found",
      message:
        "Tool 'completely_unrelated_xyz' not found. Call tool_search to find available T3 Code tools.",
    });
    expect(suggestTools(CATALOG, "disabled_secret")).not.toContain("disabled_secret");
  });

  it("bounds Expected inputSchema output for oversized schemas and oversized error messages", () => {
    const hugeTool: DiscoverableTool = {
      name: "t3_huge",
      description: "Huge schema tool.",
      inputSchema: {
        type: "object",
        properties: {
          alpha: { type: "string", description: "x".repeat(9_000) },
          beta: { type: "number" },
        },
      },
    };
    const recovery = formatToolCallInvalidParams("t3_huge", "Invalid alpha", [hugeTool], 8_000);
    expect(recovery.kind).toBe("validation");
    if (recovery.kind === "validation") {
      expect(Buffer.byteLength(recovery.text, "utf8")).toBeLessThanOrEqual(8_000);
      expect(recovery.text).toContain("Accepted arguments: alpha, beta.");
      expect(recovery.text).not.toContain("Expected inputSchema:");
    }

    const hugeError = formatToolCallInvalidParams(
      "t3_huge",
      `Invalid value: ${"z".repeat(9_500)}`,
      [hugeTool],
      500,
    );
    expect(hugeError.kind).toBe("validation");
    if (hugeError.kind === "validation") {
      expect(Buffer.byteLength(hugeError.text, "utf8")).toBeLessThanOrEqual(500);
      expect(hugeError.text).toContain("Accepted arguments: alpha, beta.");
    }
  });
});
