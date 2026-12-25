import * as NodeZlib from "node:zlib";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

// Cloudflare closes idle streams after about 100 seconds.
const HEARTBEAT_INTERVAL = Duration.seconds(20);
const ZSTD_STREAM_LEVEL = 3;
const GZIP_STREAM_LEVEL = 6;

type EventStreamEncoding = "zstd" | "gzip";

const SUPPORTED_ENCODINGS: ReadonlyArray<EventStreamEncoding> =
  typeof NodeZlib.createZstdCompress === "function" ? ["zstd", "gzip"] : ["gzip"];

const ACCEPT_ENCODING_MEMBER =
  /^([a-z0-9!#$%&'*+.^_`|~-]+)(?:;q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/;

const negotiateEventStreamEncoding = (
  acceptEncoding: string | undefined,
): EventStreamEncoding | undefined => {
  if (acceptEncoding === undefined) return undefined;
  const accepted = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const member = part
      .trim()
      .toLowerCase()
      .replace(/[ \t]*;[ \t]*/g, ";");
    if (member === "") continue;
    const match = ACCEPT_ENCODING_MEMBER.exec(member);
    if (match === null) return undefined;
    accepted.set(match[1]!, match[2] === undefined ? 1 : Number(match[2]));
  }
  let best: EventStreamEncoding | undefined;
  let bestQ = 0;
  for (const encoding of SUPPORTED_ENCODINGS) {
    const q = accepted.get(encoding) ?? accepted.get("*");
    if (q !== undefined && q > bestQ) {
      best = encoding;
      bestQ = q;
    }
  }
  return best;
};

const compressEventStream = (bytes: Stream.Stream<Uint8Array>, encoding: EventStreamEncoding) =>
  NodeStream.pipeThroughDuplex(bytes, {
    evaluate: () =>
      encoding === "zstd"
        ? NodeZlib.createZstdCompress({
            params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: ZSTD_STREAM_LEVEL },
            flush: NodeZlib.constants.ZSTD_e_flush,
          })
        : NodeZlib.createGzip({
            level: GZIP_STREAM_LEVEL,
            flush: NodeZlib.constants.Z_SYNC_FLUSH,
          }),
  });

/** Server-sent events with a heartbeat, per-event streaming compression, and no proxy buffering. */
export const eventStreamResponse = <A>(
  events: Stream.Stream<A>,
  encode: (event: A) => Effect.Effect<string, Schema.SchemaError>,
) =>
  Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
    const data = events.pipe(
      Stream.mapEffect((event) =>
        encode(event).pipe(
          Effect.map((json) => [`data: ${json}\n\n`]),
          // The reader misses one update instead of the whole stream.
          Effect.catch(() =>
            Effect.logWarning("Dropped a stream event that failed to encode.").pipe(Effect.as([])),
          ),
        ),
      ),
      Stream.flattenIterable,
    );
    const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(Stream.map(() => ": ping\n\n"));
    const rawBytes = data.pipe(
      Stream.merge(heartbeat, { haltStrategy: "left" }),
      Stream.encodeText,
    );
    const encoding = negotiateEventStreamEncoding(request.headers["accept-encoding"]);
    const body = encoding === undefined ? rawBytes : compressEventStream(rawBytes, encoding);
    return HttpServerResponse.stream(body, {
      contentType: "text/event-stream",
      // no-transform keeps proxies and HttpMiddleware.compression from buffering or re-encoding.
      headers: {
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
        vary: "Accept-Encoding",
        ...(encoding === undefined ? {} : { "content-encoding": encoding }),
      },
    });
  });
