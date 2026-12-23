import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

// Leave room for the MCP envelope and status below agy's inline result cap.
const HEAD = 2048;
const TAIL = 4096;

export const readBashOutput = Effect.fn("BashOutput.read")(function* (logPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(logPath);
  const size = Number((yield* file.stat).size);
  const read = (position: number, length: number) =>
    file
      .readAlloc(length, { position: BigInt(position) })
      .pipe(Effect.map(Option.getOrElse(() => new Uint8Array(0))));
  if (size <= HEAD + TAIL) {
    const output = size === 0 ? "" : new TextDecoder().decode(yield* read(0, size));
    return { output, truncated: false };
  }
  const head = new TextDecoder().decode(yield* read(0, HEAD), { stream: true });
  const tail = yield* read(size - TAIL, TAIL);
  const start = tail.findIndex((b) => (b & 0xc0) !== 0x80);
  const last = start < 0 ? "" : new TextDecoder().decode(tail.subarray(start));
  const omittedBytes =
    size - new TextEncoder().encode(head).length - (start < 0 ? 0 : tail.length - start);
  const marker = `... [output truncated: omitted ${omittedBytes} of ${size} bytes; full output at ${logPath}] ...`;
  return { output: [head, marker, last].join("\n"), truncated: true };
}, Effect.scoped);

export const scopeUnavailable = (memoryMiB: number) =>
  `Host cannot enforce the requested memory limit (${memoryMiB} MiB); refusing to start command.`;

export const waitExceeded = (wait: number) =>
  `Requested wait (${wait}s) exceeds the maximum foreground wait (30s). Retry with wait <= 30, or pass wait: 0 to start in the background immediately.`;

export function leftoverProcessesNotice(exitCode: number | null, terminated: boolean) {
  const exitSummary = exitCode === null ? "no exit code" : `exit code ${exitCode}`;
  const action = terminated
    ? "detected and terminated on command exit"
    : "detected on command exit (termination could not be confirmed)";
  return `Leftover background processes were ${action} (${exitSummary}). For background work, run the command directly with wait: 0 instead of detaching it in the shell (&, nohup, setsid).`;
}

export const STANDALONE_CD_NOTE =
  "Note: Each `bash` call runs in a fresh shell, so a standalone `cd` does not persist across calls. Pass the `cwd` parameter or chain commands in one call (`cd <dir> && <cmd>`).";

export function isStandaloneCd(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "cd") return true;
  if (!/^cd[ \t]/.test(trimmed)) return false;

  let quote: "'" | '"' | null = null;
  let atWordStart = true;

  for (let i = 2; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      i += 1;
      atWordStart = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atWordStart = false;
      continue;
    }
    if (ch === " " || ch === "\t") {
      atWordStart = true;
      continue;
    }
    if (ch === "#" && atWordStart) {
      return !trimmed.includes("\n", i) && !trimmed.includes("\r", i);
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">"
    ) {
      return false;
    }
    atWordStart = false;
  }

  return quote === null;
}

export function finished(exitCode: number | null, output: string, failure?: string, note?: string) {
  const header =
    failure ??
    (exitCode === null ? "Command exited without an exit code." : `Exit code: ${exitCode}`);
  const parts = [header, output || "(no output)"];
  if (note) parts.push(note);
  return parts.join("\n\n");
}

export function background(id: string, logPath: string, wait: number, output: string) {
  const header =
    wait === 0
      ? `Running in background: ${id}`
      : `Still running after ${wait}s; continuing in background: ${id}`;
  return [
    header,
    `Log: ${logPath}`,
    "T3 will wake this thread when it exits. If you have no other independent work, end your turn to wait passively; do not run sleep or poll the log. Stop it with t3_background_job_stop if needed.",
    output,
  ].join("\n");
}
