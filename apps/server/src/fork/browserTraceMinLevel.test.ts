import { expect, it } from "@effect/vitest";
import type { OtlpTraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";

import { atTraceMinLevel } from "./browserTraceMinLevel.ts";

const span = (spanId: string, overrides: Partial<OtlpTraceRecord> = {}): OtlpTraceRecord => ({
  type: "otlp-span",
  name: "EnvironmentShellState.applyItems",
  kind: "internal",
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId,
  sampled: true,
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "1100000",
  durationMs: 0.1,
  attributes: {},
  events: [],
  links: [],
  resourceAttributes: {},
  scope: { attributes: {} },
  status: { code: "0" },
  ...overrides,
});

const logged = (level: unknown) => ({
  events: [{ name: "log", timeUnixNano: "1050000", attributes: { "effect.logLevel": level } }],
});

const records = [
  span("succeeded"),
  span("interrupted", { attributes: { "effect.fiber.interrupted": true } }),
  span("info-log", logged("INFO")),
  span("object-log", logged({ toString: "WARN" })),
  span("warn-log", logged("WARN")),
  span("failed", { status: { code: "2", message: "boom" } }),
];

it.each([
  ["Info", ["succeeded", "interrupted", "info-log", "object-log", "warn-log", "failed"]],
  ["Warn", ["warn-log", "failed"]],
  ["Error", ["failed"]],
  ["None", []],
] as const)("at trace level %s, writes only browser spans of that level", (minLevel, expected) => {
  const written: Array<string> = [];
  const sink: TraceSink = {
    filePath: "unused",
    push: (record) => written.push(record.spanId),
    flush: Effect.void,
    flushSync: () => {},
    close: () => Effect.void,
  };
  const filtered = atTraceMinLevel(sink, minLevel);
  for (const record of records) filtered.push(record);
  expect(written).toEqual(expected);
});
