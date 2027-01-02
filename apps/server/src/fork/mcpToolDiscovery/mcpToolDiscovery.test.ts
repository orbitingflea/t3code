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

const makeTool = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
): DiscoverableTool => ({
  name,
  description,
  inputSchema: { type: "object", properties },
});

const CATALOG: ReadonlyArray<DiscoverableTool> = [
  makeTool("delegate_task", "Start one child agent with task.", { task: { type: "string" } }),
  makeTool(
    "schedule_task",
    "Schedule a task with interval, fixed time, once, or webhook trigger.",
    {
      prompt: { type: "string" },
    },
  ),
  makeTool("t3_thread_read", "Read any thread by id with messages, trace, or activity view.", {
    threadId: { type: "string" },
    view: { type: "string" },
  }),
  makeTool("t3_thread_list", "List threads newest first by project.", {
    allProjects: { type: "boolean" },
  }),
  makeTool("t3_thread_send", "Message a thread whose modes are within yours.", {
    threadId: { type: "string" },
  }),
  makeTool("t3_thread_send_attachments", "Send attachments to a thread.", {
    attachments: { type: "array" },
  }),
  makeTool(
    "t3_attachment_prepare_upload",
    "POST the file bytes to uploadUrl, then send with attachmentId.",
    { upload: { type: "object" } },
  ),
  makeTool("t3_attachment_discard", "Discard a pending upload (not a sent attachment).", {
    attachmentId: { type: "string" },
  }),
  makeTool("t3_worktree_handoff", "Move this thread to a new git worktree and branch.", {
    branch: { type: "string" },
  }),
  makeTool("t3_worktree_status", "Report this thread's worktree path and branch."),
  makeTool("t3_worktree_list", "List branch refs and checkout paths for a workspace.", {
    query: { type: "string" },
  }),
  makeTool("t3_project_create", "Register a project folder.", { title: { type: "string" } }),
  makeTool("t3_project_read", "Read one project: workspace and saved scripts.", {
    projectId: { type: "string" },
  }),
  makeTool("preview_open", "Open a preview tab in this thread and show it in the browser.", {
    url: { type: "string" },
  }),
  makeTool("preview_snapshot", "Inspect page state, elements, and screenshot size.", {
    includeImage: { type: "boolean" },
  }),
  makeTool("device_list", "List iOS Simulators and Android Emulators on every device host.", {
    hostId: { type: "string" },
  }),
  makeTool("device_open", "Open a simulator or emulator for this thread.", {
    deviceId: { type: "string" },
  }),
  makeTool("device_screenshot", "Get a PNG of an open device screen."),
  makeTool("device_close", "Remove a device from this thread."),
  makeTool("html_preview", "Check HTML before html_render.", { html: { type: "string" } }),
  makeTool("html_render", "Show a finished HTML chart, diagram, or mockup inline.", {
    html: { type: "string" },
  }),
  makeTool("request_secret", "Ask for secrets in a private card.", { title: { type: "string" } }),
  makeTool("t3_environment_links", "List linked environments and whether each answers now."),
  makeTool("link_pull_request", "Link a PR to this thread.", { url: { type: "string" } }),
  makeTool("link_pull_requests", "Link several PRs to a thread.", { urls: { type: "array" } }),
  makeTool("read_pull_request_guide", "Read the stored PR guide and run state.", {
    number: { type: "integer" },
  }),
  makeTool("pull_request_read", "Read a pull request body, checks, and conversation.", {
    number: { type: "integer" },
  }),
  makeTool("pull_request_create", "Create a pull request for the current branch.", {
    title: { type: "string" },
  }),
  makeTool("pull_request_merge", "Merge a pull request.", { number: { type: "integer" } }),
  makeTool("t3_environment_read", "Read this server's identity, preferences, and machine load."),
];

describe("stripT3McpServerPrefix", () => {
  it("strips Antigravity, Claude, and ACP prefixes for t3-code", () => {
    expect(stripT3McpServerPrefix("mcp_t3-code_t3_thread_read")).toBe("t3_thread_read");
    expect(stripT3McpServerPrefix("mcp__t3-code__pull_request_merge")).toBe("pull_request_merge");
    expect(stripT3McpServerPrefix("mcp__t3_code__device_open")).toBe("device_open");
    expect(stripT3McpServerPrefix("t3-code.html_render")).toBe("html_render");
    expect(stripT3McpServerPrefix("t3-code::html_render")).toBe("html_render");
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
    expect(searchTools(CATALOG, "t3_thread_*").tools.map((t) => t.name)).toEqual([
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_send",
      "t3_thread_send_attachments",
    ]);
    expect(searchTools(CATALOG, "ios").tools.map((t) => t.name)).toEqual(["device_list"]);
    expect(searchTools(CATALOG, "iOS").tools.map((t) => t.name)).toEqual(["device_list"]);
  });

  it("resolves domain synonyms without short-substring false positives", () => {
    const prMatches = searchTools(CATALOG, "pr").tools.map((t) => t.name);
    expect(prMatches.slice(0, 3)).toEqual([
      "pull_request_create",
      "pull_request_merge",
      "pull_request_read",
    ]);
    expect(
      searchTools(CATALOG, "PRs")
        .tools.map((t) => t.name)
        .slice(0, 3),
    ).toEqual(["pull_request_create", "pull_request_merge", "pull_request_read"]);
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

  it("reports an oversized single-tool schema without suggesting another exact-name search and bounds JSON-escaped fallback size", () => {
    const singleHuge: ReadonlyArray<DiscoverableTool> = [
      {
        name: "t3_single_huge",
        description: `${'"\\'.repeat(150)}\u0007${"d".repeat(300)}`,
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

  it("accepts omitted, null, and plain object arguments while stripping undeclared toolSummary", () => {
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
          arguments: { threadId: "t1", toolSummary: "Read thread" },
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

  it("blocks meta tools including server-prefixed names without rewriting non-meta names", () => {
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
      parseToolCallRequest({ name: "t3-code.tool_search", arguments: {} }, CATALOG, formatUnknown),
    ).toEqual({
      ok: false,
      message: "Cannot invoke 'tool_search' via tool_call.",
    });

    expect(
      parseToolCallRequest(
        { name: "mcp_t3-code_t3_thread_read", arguments: { threadId: "t1" } },
        CATALOG,
        formatUnknown,
      ),
    ).toEqual({
      ok: true,
      name: "mcp_t3-code_t3_thread_read",
      arguments: { threadId: "t1" },
    });
  });

  it("rejects non-object arguments including JSON strings and unknown top-level keys", () => {
    for (const bad of ["{}", "[]", "{invalid", "42", [1], 123, true]) {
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
  it("hints bare tool name on server-prefixed visible tools and suggests matches on typos without leaking disabled tools", () => {
    expect(
      formatToolCallInvalidParams(
        "mcp_t3-code_t3_thread_read",
        "Tool 'mcp_t3-code_t3_thread_read' not found",
        CATALOG,
      ),
    ).toEqual({
      kind: "not_found",
      message:
        "Tool 'mcp_t3-code_t3_thread_read' not found. Pass the bare tool name 't3_thread_read' without the server prefix.",
    });

    expect(
      formatToolCallInvalidParams(
        "t3-code.html_render",
        "Tool 't3-code.html_render' not found",
        CATALOG,
      ),
    ).toEqual({
      kind: "not_found",
      message:
        "Tool 't3-code.html_render' not found. Pass the bare tool name 'html_render' without the server prefix.",
    });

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

  it("bounds Expected inputSchema output and only directs to tool_search when the schema fits its budget", () => {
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
      expect(recovery.text).toBe("Invalid alpha\nAccepted arguments: alpha, beta.");
    }

    const compactTool: DiscoverableTool = {
      name: "t3_compact",
      description: "Compact schema tool.",
      inputSchema: {
        type: "object",
        properties: {
          alpha: { type: "string" },
          beta: { type: "number" },
        },
      },
    };
    const hugeError = formatToolCallInvalidParams(
      "t3_compact",
      `Invalid value: ${"z".repeat(9_500)}`,
      [compactTool],
      500,
    );
    expect(hugeError.kind).toBe("validation");
    if (hugeError.kind === "validation") {
      expect(Buffer.byteLength(hugeError.text, "utf8")).toBeLessThanOrEqual(500);
      expect(hugeError.text).toContain(
        'Accepted arguments: alpha, beta. Call tool_search with query "t3_compact" for schema details.',
      );
    }
  });
});
