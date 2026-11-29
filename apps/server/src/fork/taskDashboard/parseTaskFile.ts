import {
  DASHBOARD_TASK_STATES,
  type DashboardTask,
  type DashboardTaskState,
} from "@t3tools/contracts";
import { parse as parseYaml } from "yaml";

const TASK_FILENAME_RE = /^(t-[1-9][0-9]*)\.md$/;
const TASK_ID_RE = /^t-([1-9][0-9]*)$/;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

const ALLOWED_KEYS = new Set([
  "id",
  "title",
  "state",
  "projects",
  "thread_key",
  "status",
  "ask",
  "created_at",
  "updated_at",
]);
const STATE_SET: ReadonlySet<string> = new Set(DASHBOARD_TASK_STATES);
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Matches `t-<n>.md` and returns its task id stem, or null for any other filename. */
export function taskIdFromFilename(filename: string): string | null {
  const match = TASK_FILENAME_RE.exec(filename);
  return match?.[1] ?? null;
}

function taskNumber(taskId: string): number | null {
  const match = TASK_ID_RE.exec(taskId);
  if (match === null) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : null;
}

function hasDisallowedInlineChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function hasLoneSurrogateOrNul(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function validateInline(value: string): string | null {
  if (hasDisallowedInlineChar(value)) return null;
  const cleaned = value.trim();
  return cleaned === "" ? null : cleaned;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Validates an ISO-8601 UTC timestamp and returns a monotonic microsecond sort key. */
function parseTimestampSortKey(value: string): bigint | null {
  const match = TIMESTAMP_RE.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]!;
  if (day < 1 || day > maxDay) return null;
  const frac = (match[7] ?? "").padEnd(6, "0");
  return BigInt(`${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}${match[6]}${frac}`);
}

function splitFrontmatter(
  text: string,
): { readonly frontmatter: string; readonly body: string } | null {
  let pos: number;
  if (text.startsWith("---\n")) pos = 4;
  else if (text.startsWith("---\r\n")) pos = 5;
  else return null;

  const headerLines: string[] = [];
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const line = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
    const stripped = nl !== -1 && line.endsWith("\r") ? line.slice(0, -1) : line;
    if (stripped.includes("\r")) return null;
    if (stripped === "---") {
      const body = nl === -1 ? "" : text.slice(nl + 1);
      return { frontmatter: headerLines.join("\n"), body };
    }
    headerLines.push(stripped);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

function readOptionalInline(
  record: Readonly<Record<string, unknown>>,
  key: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  const raw = record[key];
  if (raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false };
  const cleaned = validateInline(raw);
  return cleaned === null ? { ok: false } : { ok: true, value: cleaned };
}

/**
 * Parses one flat-store Markdown task file, returning null when the file does not satisfy the
 * task frontmatter contract or its `id` does not match `expectedId`.
 */
export function parseTaskFile(text: string, expectedId?: string): DashboardTask | null {
  const split = splitFrontmatter(text);
  if (split === null) return null;
  if (hasLoneSurrogateOrNul(split.body)) return null;

  let parsed: unknown;
  try {
    parsed = parseYaml(split.frontmatter, { uniqueKeys: true, maxAliasCount: 0 });
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }

  const id = record.id;
  if (typeof id !== "string" || taskNumber(id) === null) return null;
  if (expectedId !== undefined && id !== expectedId) return null;

  if (typeof record.title !== "string") return null;
  const title = validateInline(record.title);
  if (title === null) return null;

  const rawState = record.state;
  if (typeof rawState !== "string" || !STATE_SET.has(rawState)) return null;
  const state = rawState as DashboardTaskState;

  const createdAt = record.created_at;
  const updatedAt = record.updated_at;
  if (
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    parseTimestampSortKey(createdAt) === null ||
    parseTimestampSortKey(updatedAt) === null
  ) {
    return null;
  }

  const dedupedProjects: string[] = [];
  if (record.projects !== undefined) {
    if (!Array.isArray(record.projects)) return null;
    const seenProjects = new Set<string>();
    for (const rawProject of record.projects) {
      if (typeof rawProject !== "string") return null;
      const label = validateInline(rawProject);
      if (label === null) return null;
      if (!seenProjects.has(label)) {
        seenProjects.add(label);
        dedupedProjects.push(label);
      }
    }
  }

  const threadKey = readOptionalInline(record, "thread_key");
  const status = readOptionalInline(record, "status");
  const ask = readOptionalInline(record, "ask");
  if (!threadKey.ok || !status.ok || !ask.ok) return null;
  if (state === "blocked" && ask.value === null) return null;
  if (state !== "blocked" && ask.value !== null) return null;

  return {
    id,
    title,
    state,
    projects: dedupedProjects,
    threadKey: threadKey.value,
    status: status.value,
    ask: ask.value,
    createdAt,
    updatedAt,
    body: split.body,
  };
}

/** Sorts tasks by `updatedAt` descending, breaking ties by numeric task id descending. */
export function compareDashboardTasks(left: DashboardTask, right: DashboardTask): number {
  const leftTime = parseTimestampSortKey(left.updatedAt) ?? 0n;
  const rightTime = parseTimestampSortKey(right.updatedAt) ?? 0n;
  if (leftTime !== rightTime) return leftTime > rightTime ? -1 : 1;
  return (taskNumber(right.id) ?? 0) - (taskNumber(left.id) ?? 0);
}
