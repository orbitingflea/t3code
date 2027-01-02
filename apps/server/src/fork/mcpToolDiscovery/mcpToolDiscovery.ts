import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const MAX_SEARCH_RESULTS = 10;
export const MAX_PROXY_SCHEMA_BYTES = 8_000;
const DEFAULT_SUGGESTION_LIMIT = 5;
const MAX_SUGGESTION_QUERY_LENGTH = 500;

const T3_MCP_SERVER_PREFIX = /^(?:@|mcp_{1,2})?t3[-_]code(?:_{1,2}|:{1,2}|[/.])/i;
const META_TOOL_NAMES = new Set(["tool_call", "tool_search"]);

const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

const IRREGULAR_SINGULARS: ReadonlyMap<string, string> = new Map([
  ["prs", "pr"],
  ["ids", "id"],
  ["queries", "query"],
  ["replies", "reply"],
  ["summaries", "summary"],
  ["entries", "entry"],
  ["histories", "history"],
  ["repositories", "repository"],
  ["directories", "directory"],
  ["capabilities", "capability"],
  ["policies", "policy"],
  ["dependencies", "dependency"],
]);

const SYNONYM_PHRASES: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>> = new Map([
  ["pr", [["pull", "request"]]],
  ["remind", [["schedule", "task"]]],
  ["reminder", [["schedule", "task"]]],
  ["cron", [["schedule", "task"]]],
  ["recurring", [["schedule", "task"]]],
  ["browser", [["preview"]]],
  ["simulator", [["device"]]],
  ["emulator", [["device"]]],
  ["phone", [["device"]]],
  ["mobile", [["device"]]],
  ["chart", [["html"]]],
  ["diagram", [["html"]]],
  ["credential", [["secret"]]],
  ["password", [["secret"]]],
  ["machine", [["environment"]]],
]);

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface DiscoverableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export interface PackedToolResult {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchOutput {
  readonly tools: ReadonlyArray<PackedToolResult>;
  readonly notice?: string;
}

export type ParsedToolCallRequest =
  | {
      readonly ok: true;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export type ToolCallInvalidParamsRecovery =
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "validation"; readonly text: string }
  | { readonly kind: "pass_through" };

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(encodeJsonText(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const fitPrefix = (text: string, maxChars: number, fits: (prefix: string) => boolean): string => {
  let lo = 0;
  let hi = Math.min(text.length, maxChars);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(text.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  return text.slice(0, lo);
};

const truncateUtf8 = (text: string, maxBytes: number): string =>
  maxBytes <= 0
    ? ""
    : Buffer.byteLength(text, "utf8") <= maxBytes
      ? text
      : fitPrefix(text, text.length, (prefix) => Buffer.byteLength(prefix, "utf8") <= maxBytes);

const fitSerializedDescription = (
  toolName: string,
  rawDescription: string,
  suffix: string,
  totalMatched: number,
  maxBytes: number,
): string => {
  const fits = (description: string) =>
    utf8Bytes(buildSearchOutput([{ name: toolName, description }], totalMatched, 1)) <= maxBytes;
  if (fits(suffix)) {
    return `${fitPrefix(rawDescription, 200, (prefix) => fits(`${prefix}${suffix}`))}${suffix}`;
  }
  return fits("") ? fitPrefix(rawDescription, 200, fits) : "";
};

/** Strips a leading T3 Code MCP server prefix when a caller copies its harness tool name. */
export const stripT3McpServerPrefix = (rawName: string): string => {
  const trimmed = rawName.trim();
  const stripped = trimmed.replace(T3_MCP_SERVER_PREFIX, "");
  return stripped.length > 0 ? stripped : trimmed;
};

export const normalizeToken = (raw: string): string => {
  const token = raw.toLowerCase();
  const irregular = IRREGULAR_SINGULARS.get(token);
  if (irregular !== undefined) return irregular;
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (/(?:ch|sh|x|z|ss)es$/u.test(token) && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !/(?:ss|us|is|as)$/u.test(token)) return token.slice(0, -1);
  return token;
};

const splitWords = (text: string): ReadonlyArray<string> =>
  text
    .replace(/([a-z0-9]{2,})([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z](?:[a-rt-z]|s[a-z]))/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);

const descriptionTokens = (text: string): ReadonlySet<string> => {
  const tokens = new Set(splitWords(text).map(normalizeToken));
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/u)) {
    if (word.length > 0) tokens.add(normalizeToken(word));
  }
  return tokens;
};

const normalizeIdentifier = (text: string): string =>
  stripT3McpServerPrefix(text).toLowerCase().replace(/-/gu, "_").replace(/\*+$/u, "");

interface ParsedQuery {
  readonly rawParts: ReadonlyArray<string>;
  readonly rawIdentifier: string;
  readonly rawIdentifiers: ReadonlySet<string>;
  readonly tokens: ReadonlyArray<string>;
}

const parseQuery = (query: string): ParsedQuery => {
  const trimmed = query.trim();
  const rawParts = trimmed.split(/\s+/u).filter(Boolean);
  const rawIdentifier = normalizeIdentifier(trimmed);
  const rawIdentifiers = new Set(
    rawParts.map(normalizeIdentifier).filter((part) => part.length > 0),
  );
  const deduped = Array.from(
    new Set(splitWords(stripT3McpServerPrefix(trimmed)).map(normalizeToken)),
  );
  const nonStop = deduped.filter((token) => !STOPWORDS.has(token));
  const meaningful = nonStop.filter((token) => token !== "t3");
  const tokens = meaningful.length > 0 ? meaningful : nonStop.length > 0 ? nonStop : deduped;
  return { rawParts, rawIdentifier, rawIdentifiers, tokens };
};

const startsWithTokenSequence = (
  haystack: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
): boolean =>
  needle.length > 0 &&
  haystack.length >= needle.length &&
  needle.every((token, index) => haystack[index] === token);

const scoreTool = (tool: Pick<DiscoverableTool, "name" | "description">, parsed: ParsedQuery) => {
  if (parsed.tokens.length === 0 && parsed.rawIdentifier.length === 0) {
    return { score: 0, startsWithPrimary: false, coreTokenCount: 0 };
  }
  const nameLower = tool.name.toLowerCase();
  const unprefixed = nameLower.startsWith("t3_") ? nameLower.slice(3) : nameLower;
  const nameTokens = splitWords(tool.name).map(normalizeToken);
  const coreTokens = nameTokens[0] === "t3" ? nameTokens.slice(1) : nameTokens;
  const coreTokenSet = new Set(coreTokens);
  const nameTokenSet = new Set(nameTokens);
  const descriptionLower = tool.description.toLowerCase();
  const descriptionTokenSet = descriptionTokens(tool.description);

  let total = 0;

  if (
    parsed.rawIdentifier === nameLower ||
    parsed.rawIdentifier === unprefixed ||
    parsed.rawIdentifiers.has(nameLower) ||
    parsed.rawIdentifiers.has(unprefixed)
  ) {
    total += 1000;
  } else if (
    parsed.rawIdentifier.length >= 3 &&
    !parsed.rawIdentifier.includes(" ") &&
    (nameLower.startsWith(parsed.rawIdentifier) || unprefixed.startsWith(parsed.rawIdentifier))
  ) {
    total += 200;
  }

  let matchedTokens = 0;
  let matchedNameTokens = 0;
  for (const token of parsed.tokens) {
    const matchesNameExact = token === "t3" ? nameTokenSet.has(token) : coreTokenSet.has(token);
    if (matchesNameExact) {
      total += 30;
      matchedTokens += 1;
      matchedNameTokens += 1;
      continue;
    }
    const phrases = SYNONYM_PHRASES.get(token);
    if (phrases !== undefined) {
      let synonymBoost = 0;
      for (const phrase of phrases) {
        if (phrase.every((word) => coreTokenSet.has(word))) {
          synonymBoost = Math.max(
            synonymBoost,
            startsWithTokenSequence(coreTokens, phrase) ? 54 : 24,
          );
        }
      }
      if (synonymBoost > 0) {
        total += synonymBoost;
        matchedTokens += 1;
        matchedNameTokens += 1;
        continue;
      }
    }
    if (token.length >= 3 && coreTokens.some((candidate) => candidate.startsWith(token))) {
      total += 12;
      matchedTokens += 1;
      matchedNameTokens += 1;
      continue;
    }
    if (token.length >= 4 && nameLower.includes(token)) {
      total += 8;
      matchedTokens += 1;
      matchedNameTokens += 1;
      continue;
    }
    if (descriptionTokenSet.has(token)) {
      total += 6;
      matchedTokens += 1;
      continue;
    }
    if (token.length >= 4 && descriptionLower.includes(token)) {
      total += 2;
      matchedTokens += 1;
    }
  }

  if (parsed.tokens.length >= 2) {
    if (matchedTokens === parsed.tokens.length) total += 40;
    if (matchedNameTokens === parsed.tokens.length) total += 40;
  }

  if (startsWithTokenSequence(coreTokens, parsed.tokens)) {
    total += 50;
  }

  const firstToken = parsed.tokens[0];
  const startsWithPrimary =
    firstToken !== undefined &&
    (coreTokens[0] === firstToken ||
      nameLower.startsWith(firstToken) ||
      unprefixed.startsWith(firstToken));

  return { score: total, startsWithPrimary, coreTokenCount: coreTokens.length };
};

const matchesPatternIdentifier = (name: string, rawPart: string): boolean => {
  const nameLower = name.toLowerCase();
  const unprefixed = nameLower.startsWith("t3_") ? nameLower.slice(3) : nameLower;
  const normalized = normalizeIdentifier(rawPart);
  if (normalized.length === 0) return false;
  if (rawPart.endsWith("*")) {
    return nameLower.startsWith(normalized) || unprefixed.startsWith(normalized);
  }
  return nameLower === normalized || unprefixed === normalized;
};

const rankTools = <T extends Pick<DiscoverableTool, "name" | "description">>(
  tools: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> => {
  const parsed = parseQuery(query);
  const searchable = tools.filter((tool) => !META_TOOL_NAMES.has(tool.name));
  if (parsed.rawParts.length > 0) {
    const directMatches: Array<T> = [];
    let allPartsMatched = true;
    for (const part of parsed.rawParts) {
      const matched = searchable.filter((tool) => matchesPatternIdentifier(tool.name, part));
      if (matched.length === 0) {
        allPartsMatched = false;
        break;
      }
      for (const tool of matched) {
        if (!directMatches.includes(tool)) directMatches.push(tool);
      }
    }
    if (allPartsMatched && directMatches.length > 0) {
      return directMatches.sort((a, b) => a.name.localeCompare(b.name));
    }
  }
  return searchable
    .map((tool) => ({ tool, ...scoreTool(tool, parsed) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.startsWithPrimary) - Number(a.startsWithPrimary) ||
        a.coreTokenCount - b.coreTokenCount ||
        a.tool.name.localeCompare(b.tool.name),
    )
    .map((entry) => entry.tool);
};

const buildSearchOutput = (
  tools: ReadonlyArray<PackedToolResult>,
  totalMatched: number,
  schemasOmitted: number,
): ToolSearchOutput => {
  const notices: Array<string> = [];
  const omittedTools = totalMatched - tools.length;
  if (omittedTools > 0) {
    notices.push(
      `More tools matched than shown (${omittedTools} omitted). Search a more specific name.`,
    );
  }
  if (schemasOmitted > 0) {
    if (tools.length === 1 && schemasOmitted === 1 && omittedTools === 0) {
      notices.push("Omitted inputSchema for 1 tool because it exceeds the response budget.");
    } else {
      notices.push(
        `Omitted inputSchema for ${schemasOmitted} ${schemasOmitted === 1 ? "tool" : "tools"} to fit response budget; search an exact tool name for its schema.`,
      );
    }
  }
  return notices.length === 0 ? { tools } : { tools, notice: notices.join(" ") };
};

/** Ranks matching tools and, in proxy mode, packs schemas within the response byte budget. */
export const searchTools = (
  tools: ReadonlyArray<DiscoverableTool>,
  query: string,
  options?: {
    readonly includeSchemas?: boolean;
    readonly maxResults?: number;
    readonly maxBytes?: number;
  },
): ToolSearchOutput => {
  const maxResults = options?.maxResults ?? MAX_SEARCH_RESULTS;
  const maxBytes = options?.maxBytes ?? MAX_PROXY_SCHEMA_BYTES;
  const ranked = rankTools(tools, query);
  const found = ranked.slice(0, maxResults);

  if (options?.includeSchemas !== true) {
    return buildSearchOutput(
      found.map(({ name, description }) => ({ name, description })),
      ranked.length,
      0,
    );
  }

  const results: Array<PackedToolResult> = [];
  let schemasOmitted = 0;
  for (const tool of found) {
    const withSchema: PackedToolResult = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    const candidateWithSchema = buildSearchOutput(
      [...results, withSchema],
      ranked.length,
      schemasOmitted,
    );
    if (utf8Bytes(candidateWithSchema) <= maxBytes) {
      results.push(withSchema);
      continue;
    }

    const compact: PackedToolResult = { name: tool.name, description: tool.description };
    const candidateCompact = buildSearchOutput(
      [...results, compact],
      ranked.length,
      schemasOmitted + 1,
    );
    if (utf8Bytes(candidateCompact) <= maxBytes) {
      results.push(compact);
      schemasOmitted += 1;
      continue;
    }

    if (results.length === 0) {
      const description = fitSerializedDescription(
        tool.name,
        tool.description,
        " (Truncated: exceeds response budget.)",
        ranked.length,
        maxBytes,
      );
      results.push({ name: tool.name, description });
      schemasOmitted += 1;
    }
    break;
  }

  return buildSearchOutput(results, ranked.length, schemasOmitted);
};

export const suggestTools = (
  enabledTools: ReadonlyArray<Pick<DiscoverableTool, "name" | "description">>,
  rawName: string,
  limit = DEFAULT_SUGGESTION_LIMIT,
): ReadonlyArray<string> =>
  rankTools(enabledTools, rawName.slice(0, MAX_SUGGESTION_QUERY_LENGTH))
    .slice(0, limit)
    .map((tool) => tool.name);

const isPlainJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripUndeclaredToolSummary = (
  args: Record<string, unknown>,
  inputSchema: unknown,
): Record<string, unknown> => {
  if (!("toolSummary" in args)) return args;
  const properties = Predicate.isObject(inputSchema)
    ? (inputSchema as { readonly properties?: unknown }).properties
    : undefined;
  if (Predicate.isObject(properties) && "toolSummary" in properties) return args;
  const { toolSummary: _toolSummary, ...rest } = args;
  return rest;
};

/** Validates and normalizes `tool_call` input, accepting omitted or null arguments and stripping undeclared toolSummary. */
export const parseToolCallRequest = (
  payload: unknown,
  enabledTools: ReadonlyArray<DiscoverableTool>,
  formatUnknownKeys: (unknown: ReadonlyArray<string>, accepted: string) => string,
): ParsedToolCallRequest => {
  const record = isPlainJsonObject(payload) ? payload : undefined;
  const unknownKeys = record
    ? Object.keys(record).filter(
        (key) => key !== "name" && key !== "arguments" && key !== "toolSummary",
      )
    : [];
  if (unknownKeys.length > 0) {
    return { ok: false, message: formatUnknownKeys(unknownKeys, "name, arguments") };
  }

  const rawName = typeof record?.name === "string" ? record.name.trim() : "";
  if (rawName.length === 0) {
    return { ok: false, message: "name is required." };
  }
  if (META_TOOL_NAMES.has(rawName)) {
    return { ok: false, message: `Cannot invoke '${rawName}' via tool_call.` };
  }

  const strippedName = stripT3McpServerPrefix(rawName);
  if (META_TOOL_NAMES.has(strippedName)) {
    return { ok: false, message: `Cannot invoke '${strippedName}' via tool_call.` };
  }

  const rawArgs = record?.arguments;
  let parsedArgs: Record<string, unknown>;
  if (rawArgs === undefined || rawArgs === null) {
    parsedArgs = {};
  } else if (isPlainJsonObject(rawArgs)) {
    parsedArgs = rawArgs;
  } else {
    return { ok: false, message: "arguments must be a JSON object." };
  }

  const targetTool = enabledTools.find((tool) => tool.name === rawName);
  return {
    ok: true,
    name: rawName,
    arguments: stripUndeclaredToolSummary(parsedArgs, targetTool?.inputSchema),
  };
};

const topLevelSchemaKeys = (inputSchema: unknown): ReadonlyArray<string> => {
  if (!Predicate.isObject(inputSchema)) return [];
  const properties = (inputSchema as { readonly properties?: unknown }).properties;
  return Predicate.isObject(properties) ? Object.keys(properties) : [];
};

/** Formats actionable `tool_call` error guidance without leaking disabled tools or exceeding inline budgets. */
export const formatToolCallInvalidParams = (
  name: string,
  errorMessage: string,
  enabledTools: ReadonlyArray<DiscoverableTool>,
  maxSchemaBytes = MAX_PROXY_SCHEMA_BYTES,
): ToolCallInvalidParamsRecovery => {
  if (errorMessage === `Tool '${name}' not found`) {
    const bare = stripT3McpServerPrefix(name);
    if (bare !== name && enabledTools.some((tool) => tool.name === bare)) {
      return {
        kind: "not_found",
        message: `${errorMessage}. Pass the bare tool name '${bare}' without the server prefix.`,
      };
    }
    const suggestions = suggestTools(enabledTools, name);
    const suffix =
      suggestions.length > 0
        ? `Did you mean: ${suggestions.join(", ")}? Call tool_search to inspect schemas.`
        : "Call tool_search to find available T3 Code tools.";
    return { kind: "not_found", message: `${errorMessage}. ${suffix}` };
  }

  const entry = enabledTools.find((tool) => tool.name === name);
  if (entry === undefined) return { kind: "pass_through" };

  const withSchema = `${errorMessage}\nExpected inputSchema: ${encodeJsonText(entry.inputSchema)}`;
  if (Buffer.byteLength(withSchema, "utf8") <= maxSchemaBytes) {
    return { kind: "validation", text: withSchema };
  }

  const accepted = topLevelSchemaKeys(entry.inputSchema).join(", ") || "none";
  const schemaFitsToolSearch =
    utf8Bytes({
      tools: [{ name: entry.name, description: entry.description, inputSchema: entry.inputSchema }],
    }) <= maxSchemaBytes;
  const guidance = schemaFitsToolSearch
    ? `\nAccepted arguments: ${accepted}. Call tool_search with query "${name}" for schema details.`
    : `\nAccepted arguments: ${accepted}.`;
  const fullFallback = `${errorMessage}${guidance}`;
  if (Buffer.byteLength(fullFallback, "utf8") <= maxSchemaBytes) {
    return { kind: "validation", text: fullFallback };
  }
  const guidanceBytes = Buffer.byteLength(guidance, "utf8");
  if (guidanceBytes < maxSchemaBytes) {
    const ellipsis = "...";
    const allowedErrorBytes = Math.max(0, maxSchemaBytes - guidanceBytes - ellipsis.length);
    const clippedError =
      allowedErrorBytes > 0 ? `${truncateUtf8(errorMessage, allowedErrorBytes)}${ellipsis}` : "";
    return { kind: "validation", text: `${clippedError}${guidance}` };
  }
  return { kind: "validation", text: truncateUtf8(fullFallback, maxSchemaBytes) };
};
