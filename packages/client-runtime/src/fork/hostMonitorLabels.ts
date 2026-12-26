function pathBasename(path: string): string {
  return path.split("/").findLast((segment) => segment.length > 0) ?? path;
}

function basenameSegmentStart(path: string): number {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1;
  return path.lastIndexOf("/", end - 1) + 1;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function matchesComm(basename: string, comm: string, commTruncated: boolean): boolean {
  if (comm === "") return false;
  if (basename === comm) return true;
  return commTruncated && basename.startsWith(comm);
}

function stopsPathScan(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.includes("://") ||
    (token.startsWith("-") && token.length > 1) ||
    (token.includes("=") && !token.includes("/"))
  );
}

export function splitCommandDisplay(command: string, fallbackName: string) {
  const trimmed = command.trim();
  if (trimmed === "") return { program: fallbackName, args: "" };
  const trimmedComm = fallbackName.trim();
  if (trimmedComm !== "" && trimmed === trimmedComm) return { program: trimmed, args: "" };
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close > 0) {
      return { program: trimmed.slice(0, close + 1), args: trimmed.slice(close + 1).trim() };
    }
  }

  const comm = trimmedComm === "" ? "" : fallbackName;
  const commTruncated = comm !== "" && utf8ByteLength(comm) === 15;
  const firstMatch = /^\S+/.exec(trimmed)!;
  const firstToken = firstMatch[0];

  if (!firstToken.includes("/")) {
    if (comm !== "" && trimmed.startsWith(comm)) {
      if (/\s/.test(trimmed[comm.length]!)) {
        return { program: comm.trimEnd(), args: trimmed.slice(comm.length).trim() };
      }
      if (commTruncated) {
        const restSpace = trimmed.slice(comm.length).search(/\s/);
        const end = restSpace === -1 ? trimmed.length : comm.length + restSpace;
        return { program: trimmed.slice(0, end), args: trimmed.slice(end).trim() };
      }
    }
    return { program: firstToken, args: trimmed.slice(firstToken.length).trim() };
  }

  let matchedSegmentStart = -1;
  let matchedEnd: number | null = null;
  let tokenIndex = 0;
  for (const match of trimmed.matchAll(/\S+/g)) {
    const token = match[0];
    const end = match.index + token.length;
    if (tokenIndex > 0 && stopsPathScan(token)) break;
    const candidate = trimmed.slice(0, end);
    const segmentStart = basenameSegmentStart(candidate);
    if (
      segmentStart > matchedSegmentStart &&
      matchesComm(pathBasename(candidate), comm, commTruncated)
    ) {
      matchedSegmentStart = segmentStart;
      matchedEnd = end;
    }
    tokenIndex += 1;
  }

  const end = matchedEnd ?? firstToken.length;
  return {
    program: pathBasename(trimmed.slice(0, end)),
    args: trimmed.slice(end).trim(),
  };
}

function cgroupSegments(path: string): ReadonlyArray<string> {
  if (path === "/") return ["/"];
  const parts = path.split("/").filter((segment) => segment.length > 0);
  return parts.length > 0 ? parts : ["/"];
}

function isSystemdUnitSegment(segment: string): boolean {
  return segment.endsWith(".scope") || segment.endsWith(".service") || segment.endsWith(".slice");
}

function initialCgroupLabelDepth(segments: ReadonlyArray<string>): number {
  if (segments.length < 2) return 1;
  const leaf = segments.at(-1)!;
  const parent = segments.at(-2)!;
  if (!isSystemdUnitSegment(leaf) && (parent.endsWith(".scope") || parent.endsWith(".service"))) {
    return 2;
  }
  return 1;
}

export function formatCgroupLabels(paths: ReadonlyArray<string>): Map<string, string> {
  const entries = [...new Set(paths)].map((path) => {
    const segments = cgroupSegments(path);
    const depth = initialCgroupLabelDepth(segments);
    return { path, segments, depth, label: segments.slice(-depth).join("/") };
  });
  for (;;) {
    const counts = new Map<string, number>();
    for (const { label } of entries) counts.set(label, (counts.get(label) ?? 0) + 1);
    let changed = false;
    for (const entry of entries) {
      if (counts.get(entry.label) === 1 || entry.depth === entry.segments.length) continue;
      entry.depth += 1;
      entry.label = entry.segments.slice(-entry.depth).join("/");
      changed = true;
    }
    if (!changed) {
      return new Map(
        entries.map(({ path, label }) => [path, counts.get(label) === 1 ? label : path]),
      );
    }
  }
}
