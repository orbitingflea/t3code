import type { OtlpTraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as LogLevel from "effect/LogLevel";

// Effect's tracer writes the level of a log inside a span in upper case.
const EVENT_LEVELS: ReadonlyMap<unknown, LogLevel.LogLevel> = new Map([
  ["WARN", "Warn"],
  ["ERROR", "Error"],
  ["FATAL", "Fatal"],
]);

const reachesLevel = (record: OtlpTraceRecord, minLevel: LogLevel.LogLevel) => {
  const reaches = (level: LogLevel.LogLevel) => LogLevel.isGreaterThanOrEqualTo(level, minLevel);
  return (
    reaches(record.status?.code === "2" ? "Error" : "Info") ||
    record.events.some(({ attributes }) =>
      reaches(EVENT_LEVELS.get(attributes["effect.logLevel"]) ?? "Info"),
    )
  );
};

/**
 * `Tracer.MinimumTraceLevel` applies only to spans this server starts. OTLP carries no span level,
 * so a client span counts as Info unless it failed or holds a more severe log.
 */
export const atTraceMinLevel = (sink: TraceSink, minLevel: LogLevel.LogLevel): TraceSink => ({
  ...sink,
  push: (record) => {
    if (record.type !== "otlp-span" || reachesLevel(record, minLevel)) sink.push(record);
  },
});
