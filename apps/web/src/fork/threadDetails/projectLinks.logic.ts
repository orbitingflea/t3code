import { isHostFileRootPath } from "@t3tools/shared/hostFileLinks";
import { fileBasename } from "@t3tools/shared/path";

export const PROJECT_LINKS_FILE_PATH = ".t3/links.json";

type ProjectLinkKind = "file" | "url";

export interface ProjectLink {
  readonly label: string;
  readonly target: string;
  readonly kind: ProjectLinkKind;
}

type ProjectLinkTargetError = "empty_target" | "unsafe_scheme" | "invalid_url" | "invalid_path";

export type ProjectLinkError = ProjectLinkTargetError | "duplicate_target";

type ClassifiedTarget =
  | { readonly ok: true; readonly kind: ProjectLinkKind; readonly target: string }
  | { readonly ok: false; readonly reason: ProjectLinkTargetError };

type ProjectLinksEdit =
  | { readonly ok: true; readonly contents: string }
  | { readonly ok: false; readonly reason: ProjectLinkError };

export interface ProjectLinksFile {
  /** The entries that Quick Open can show, first entry per target. */
  readonly links: ReadonlyArray<ProjectLink>;
  /** Gives the file text with one entry added and every other entry unchanged. */
  readonly add: (target: string, label: string) => ProjectLinksEdit;
  /** Gives the file text without the shown entry for `target`, every other entry unchanged. */
  readonly remove: (target: string) => ProjectLinksEdit;
}

const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/g;
const HTTP_URL_PATTERN = /^https?:\/\//i;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[/\\]/;
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FILE_ROOT_PATTERN = /^(?:\/|~[/\\]|[a-zA-Z]:[/\\])/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectTarget(reason: ProjectLinkTargetError): ClassifiedTarget {
  return { ok: false, reason };
}

function isHostFilePath(target: string, cwd: string | null | undefined): boolean {
  if (/[?#]/.test(target)) return false;
  const path = target.replace(/\/+/g, "/").replace(/\/$/, "");
  if (isHostFileRootPath(path)) return true;
  return cwd?.startsWith("/") === true && `${path}/`.startsWith(`${cwd.replace(/\/+$/, "")}/`);
}

function normalizeFilePath(path: string): string | null {
  const root = FILE_ROOT_PATTERN.exec(path)?.[0] ?? "";
  const isDrive = WINDOWS_DRIVE_PATTERN.test(root);
  const segments = path
    .slice(root.length)
    .split(root === "" || root === "/" ? "/" : /[/\\]/)
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) return null;
  if (isDrive) return root + segments.join(root.slice(-1));
  if (segments.length === 0) return root === "" ? "." : null;
  return root.replace("\\", "/") + segments.join("/");
}

export function classifyProjectLinkTarget(
  rawTarget: string,
  options: {
    readonly cwd?: string | null | undefined;
    readonly kind?: ProjectLinkKind | undefined;
  } = {},
): ClassifiedTarget {
  const { cwd, kind } = options;
  const target = rawTarget.trim();
  if (target === "") return rejectTarget("empty_target");

  const printable = target.replace(ASCII_CONTROL_PATTERN, "");
  const isHttpUrl = HTTP_URL_PATTERN.test(printable);
  if (!isHttpUrl && !WINDOWS_DRIVE_PATTERN.test(printable) && URI_SCHEME_PATTERN.test(printable)) {
    return rejectTarget("unsafe_scheme");
  }
  if (printable !== target) return rejectTarget("invalid_url");

  if (isHttpUrl) {
    if (kind === "file") return rejectTarget("invalid_path");
    return URL.canParse(target) ? { ok: true, kind: "url", target } : rejectTarget("invalid_url");
  }

  if (target.startsWith("/")) {
    if (target.startsWith("//") || target.includes("\\")) return rejectTarget("invalid_url");
    if (kind === "url" || (kind === undefined && !isHostFilePath(target, cwd))) {
      return { ok: true, kind: "url", target };
    }
    if (/[?#]/.test(target)) return rejectTarget("invalid_path");
  } else if (kind === "url") {
    return rejectTarget("invalid_url");
  }

  const path = target.replace(/^(?:\.\/)+/, "");
  if (path !== target && URI_SCHEME_PATTERN.test(path)) return rejectTarget("unsafe_scheme");
  if (/^(?:\\|~(?![/\\]))/.test(path) || (path !== target && path.startsWith("/"))) {
    return rejectTarget("invalid_path");
  }
  const normalized = normalizeFilePath(path);
  return normalized === null
    ? rejectTarget("invalid_path")
    : { ok: true, kind: "file", target: normalized };
}

function defaultLabel(target: string, kind: ProjectLinkKind): string {
  if (kind === "file") return fileBasename(target);
  if (target.startsWith("/")) return target;
  const { host, pathname } = new URL(target);
  return pathname === "/" ? host : `${host}${pathname}`;
}

function parseEntry(entry: unknown, cwd: string | null): ProjectLink | null {
  if (!isPlainRecord(entry)) return null;
  const [rawTarget, impliedKind] =
    typeof entry.target === "string"
      ? [entry.target, undefined]
      : typeof entry.url === "string"
        ? [entry.url, "url"]
        : [entry.path, "file"];
  const kind = entry.kind === undefined ? impliedKind : entry.kind;
  if (typeof rawTarget !== "string") return null;
  if (kind !== undefined && kind !== "file" && kind !== "url") return null;
  if (impliedKind !== undefined && kind !== impliedKind) return null;

  const classified = classifyProjectLinkTarget(rawTarget, { cwd, kind });
  if (!classified.ok) return null;
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  return {
    label: label || defaultLabel(classified.target, classified.kind),
    target: classified.target,
    kind: classified.kind,
  };
}

function parseRoot(contents: string | null): unknown {
  if (contents === null || contents.trim() === "") return {};
  try {
    return JSON.parse(contents);
  } catch {
    return null;
  }
}

/** Reads the text of a links file, where null is a missing file; returns null if it is malformed. */
export function parseProjectLinksFile(
  contents: string | null,
  cwd: string | null = null,
): ProjectLinksFile | null {
  const root = parseRoot(contents);
  const entries = isPlainRecord(root) ? (root.links ?? []) : root;
  if (!Array.isArray(entries)) return null;

  const entryByTarget = new Map<string, unknown>();
  const links: ProjectLink[] = [];
  for (const entry of entries as ReadonlyArray<unknown>) {
    const link = parseEntry(entry, cwd);
    if (link === null || entryByTarget.has(link.target)) continue;
    entryByTarget.set(link.target, entry);
    links.push(link);
  }

  const withEntries = (nextEntries: ReadonlyArray<unknown>): ProjectLinksEdit => {
    const nextRoot = isPlainRecord(root) ? { ...root, links: nextEntries } : nextEntries;
    return { ok: true, contents: `${JSON.stringify(nextRoot, null, 2)}\n` };
  };

  return {
    links,
    add: (rawTarget, rawLabel) => {
      const classified = classifyProjectLinkTarget(rawTarget, { cwd });
      if (!classified.ok) return classified;
      const { kind, target } = classified;
      if (entryByTarget.has(target)) return { ok: false, reason: "duplicate_target" };
      const withoutCwd = classifyProjectLinkTarget(target);
      const needsKind = !withoutCwd.ok || withoutCwd.kind !== kind;
      const entry = {
        label: rawLabel.trim() || defaultLabel(target, kind),
        target,
        ...(needsKind ? { kind } : {}),
      };
      return withEntries([...entries, entry]);
    },
    remove: (target) => {
      const removed = entryByTarget.get(target);
      return withEntries(entries.filter((entry) => entry !== removed));
    },
  };
}
