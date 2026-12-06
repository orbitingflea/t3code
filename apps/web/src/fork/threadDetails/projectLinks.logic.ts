export const PROJECT_LINKS_FILE_PATH = ".t3/links.json";

type ProjectQuickOpenLinkKind = "file" | "url";

export interface ProjectQuickOpenLink {
  readonly label: string;
  readonly target: string;
  readonly kind: ProjectQuickOpenLinkKind;
}

export type ProjectQuickOpenLinkValidationError =
  | "empty_target"
  | "unsafe_scheme"
  | "invalid_url"
  | "invalid_path"
  | "duplicate_target";

type ClassifiedProjectLinkTarget =
  | {
      readonly ok: true;
      readonly kind: ProjectQuickOpenLinkKind;
      readonly target: string;
    }
  | {
      readonly ok: false;
      readonly reason: Exclude<ProjectQuickOpenLinkValidationError, "duplicate_target">;
    };

type ProjectLinksFileStatus = "missing" | "valid" | "invalid";

interface ParsedProjectLinksFile {
  readonly status: ProjectLinksFileStatus;
  readonly links: ReadonlyArray<ProjectQuickOpenLink>;
  readonly extraFields: Readonly<Record<string, unknown>> | null;
}

const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SAME_ORIGIN_BASE = "https://t3.invalid";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deriveProjectQuickOpenLinkLabel(
  target: string,
  kind: ProjectQuickOpenLinkKind,
): string {
  if (kind === "file") {
    if (target === ".") return ".";
    const segments = target.split("/").filter(Boolean);
    return segments.at(-1) ?? target;
  }
  if (target.startsWith("/")) return target;
  try {
    const parsed = new URL(target);
    const suffix = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.host}${suffix}`;
  } catch {
    return target;
  }
}

export function classifyProjectQuickOpenLinkTarget(rawTarget: string): ClassifiedProjectLinkTarget {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty_target" };
  }
  if (ASCII_CONTROL_PATTERN.test(trimmed)) {
    const stripped = trimmed.replaceAll(/[\u0000-\u001f\u007f]/g, "");
    if (URI_SCHEME_PATTERN.test(stripped) && !HTTP_URL_PREFIX_PATTERN.test(stripped)) {
      return { ok: false, reason: "unsafe_scheme" };
    }
    return { ok: false, reason: "invalid_url" };
  }

  if (HTTP_URL_PREFIX_PATTERN.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.hostname.length === 0
      ) {
        return { ok: false, reason: "invalid_url" };
      }
      return { ok: true, kind: "url", target: trimmed };
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
  }

  if (URI_SCHEME_PATTERN.test(trimmed)) {
    return { ok: false, reason: "unsafe_scheme" };
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) {
      return { ok: false, reason: "invalid_url" };
    }
    try {
      const parsed = new URL(trimmed, SAME_ORIGIN_BASE);
      if (parsed.origin !== SAME_ORIGIN_BASE) {
        return { ok: false, reason: "invalid_url" };
      }
      return { ok: true, kind: "url", target: trimmed };
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
  }

  if (trimmed.startsWith("\\") || trimmed.startsWith("~")) {
    return { ok: false, reason: "invalid_path" };
  }

  let normalized = trimmed;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.startsWith("/") || normalized.startsWith("\\")) {
    return { ok: false, reason: "invalid_path" };
  }
  if (URI_SCHEME_PATTERN.test(normalized)) {
    return { ok: false, reason: "unsafe_scheme" };
  }

  normalized = normalized.replace(/\/+/g, "/").replace(/\/+$/, "");
  if (normalized === "" || normalized === ".") {
    return { ok: true, kind: "file", target: "." };
  }

  const rawSegments = normalized.split("/");
  if (rawSegments.includes("..")) {
    return { ok: false, reason: "invalid_path" };
  }
  const cleanSegments = rawSegments.filter((segment) => segment !== "" && segment !== ".");
  const cleanPath = cleanSegments.length === 0 ? "." : cleanSegments.join("/");
  return { ok: true, kind: "file", target: cleanPath };
}

function parseLinkEntry(entry: unknown): ProjectQuickOpenLink | null {
  if (!isPlainRecord(entry)) return null;

  let rawTarget: string | null = null;
  let requiredKind: ProjectQuickOpenLinkKind | null = null;
  if (typeof entry.target === "string") {
    rawTarget = entry.target;
  } else if (typeof entry.url === "string") {
    rawTarget = entry.url;
    requiredKind = "url";
  } else if (typeof entry.path === "string") {
    rawTarget = entry.path;
    requiredKind = "file";
  }
  if (rawTarget === null) return null;

  if (entry.kind !== undefined) {
    if (entry.kind !== "file" && entry.kind !== "url") return null;
    requiredKind = entry.kind;
  }

  const classified = classifyProjectQuickOpenLinkTarget(rawTarget);
  if (!classified.ok) return null;
  if (requiredKind !== null && classified.kind !== requiredKind) return null;

  const rawLabel = typeof entry.label === "string" ? entry.label.trim() : "";
  const label =
    rawLabel.length > 0
      ? rawLabel
      : deriveProjectQuickOpenLinkLabel(classified.target, classified.kind);

  return {
    label,
    target: classified.target,
    kind: classified.kind,
  };
}

export function parseProjectLinksFile(contents: string | null): ParsedProjectLinksFile {
  if (contents === null || contents.trim().length === 0) {
    return { status: "missing", links: [], extraFields: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return { status: "invalid", links: [], extraFields: null };
  }

  let rawItems: ReadonlyArray<unknown>;
  let extraFields: Readonly<Record<string, unknown>> | null = null;

  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (isPlainRecord(parsed)) {
    if (parsed.links === undefined) {
      rawItems = [];
      extraFields = parsed;
    } else if (Array.isArray(parsed.links)) {
      rawItems = parsed.links;
      const preserved = Object.fromEntries(
        Object.entries(parsed).filter(([key]) => key !== "links"),
      );
      extraFields = Object.keys(preserved).length > 0 ? preserved : null;
    } else {
      return { status: "invalid", links: [], extraFields: null };
    }
  } else {
    return { status: "invalid", links: [], extraFields: null };
  }

  const seenTargets = new Set<string>();
  const links: ProjectQuickOpenLink[] = [];
  for (const item of rawItems) {
    const link = parseLinkEntry(item);
    if (link === null || seenTargets.has(link.target)) continue;
    seenTargets.add(link.target);
    links.push(link);
  }

  return { status: "valid", links, extraFields };
}

export function appendProjectQuickOpenLink(
  existing: ReadonlyArray<ProjectQuickOpenLink>,
  input: { readonly target: string; readonly label?: string },
):
  | {
      readonly ok: true;
      readonly link: ProjectQuickOpenLink;
      readonly links: ReadonlyArray<ProjectQuickOpenLink>;
    }
  | { readonly ok: false; readonly reason: ProjectQuickOpenLinkValidationError } {
  const classified = classifyProjectQuickOpenLinkTarget(input.target);
  if (!classified.ok) return classified;

  if (existing.some((entry) => entry.target === classified.target)) {
    return { ok: false, reason: "duplicate_target" };
  }

  const trimmedLabel = input.label?.trim() ?? "";
  const link: ProjectQuickOpenLink = {
    label:
      trimmedLabel.length > 0
        ? trimmedLabel
        : deriveProjectQuickOpenLinkLabel(classified.target, classified.kind),
    target: classified.target,
    kind: classified.kind,
  };

  return { ok: true, link, links: [...existing, link] };
}

export function removeProjectQuickOpenLink(
  existing: ReadonlyArray<ProjectQuickOpenLink>,
  target: string,
): ReadonlyArray<ProjectQuickOpenLink> {
  return existing.filter((entry) => entry.target !== target);
}

export function serializeProjectLinksFile(
  links: ReadonlyArray<ProjectQuickOpenLink>,
  extraFields?: Readonly<Record<string, unknown>> | null,
): string {
  const payload = {
    ...extraFields,
    links: links.map((link) => ({
      label: link.label,
      target: link.target,
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
