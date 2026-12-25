import type * as Undici from "undici";
import { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import { loadUndici } from "../../outboundHttp.ts";

const STREAMING_SYNTHESIZE_URL =
  "https://texttospeech.googleapis.com/google.cloud.texttospeech.v1.TextToSpeech/StreamingSynthesize";
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MESSAGE_HEADER_BYTES = 5;
const AUDIO_ENCODING_PCM = 7;

const chirpError = (reason: SpeechSynthesisError["reason"], cause?: unknown) =>
  new SpeechSynthesisError({ provider: "google-chirp", reason, cause });

/** An HTTP/2 dispatcher, which gRPC needs, on the proxy settings that fetch uses. */
export function makeGrpcDispatcher(): Undici.Dispatcher {
  const undici = loadUndici();
  // Keeps the connection warm between the sentences of a spoken call.
  const options = { allowH2: true, keepAliveTimeout: 60_000 };
  return undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent"
    ? new undici.EnvHttpProxyAgent({
        ...options,
        // CONNECT to an HTTPS proxy stays on HTTP/1.1; only the tunnel inside it is HTTP/2.
        clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
      })
    : new undici.Agent(options);
}

function encodeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let rest = value >>> 0;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);
  return Uint8Array.from(out);
}

const varintField = (field: number, value: number) =>
  Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);

function bytesField(field: number, ...payload: ReadonlyArray<Uint8Array>): Uint8Array {
  const body = Buffer.concat(payload);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(body.byteLength), body]);
}

const stringField = (field: number, value: string) => bytesField(field, Buffer.from(value));

function doubleField(field: number, value: number): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([encodeVarint((field << 3) | 1), bytes]);
}

export function encodeGrpcMessage(payload: Uint8Array): Uint8Array {
  const header = Buffer.alloc(MESSAGE_HEADER_BYTES);
  header.writeUInt32BE(payload.byteLength, 1);
  return Buffer.concat([header, payload]);
}

export interface ChirpSynthesisRequest {
  readonly languageCode: string;
  readonly voiceName: string;
  readonly sampleRateHertz: number;
  readonly speakingRate: number;
  readonly text: string;
}

/** The `StreamingSynthesizeRequest` messages for one text: its configuration, then the text. */
function encodeRequest(input: ChirpSynthesisRequest): Uint8Array {
  const config = bytesField(
    1,
    bytesField(1, stringField(1, input.languageCode), stringField(2, input.voiceName)),
    bytesField(
      4,
      varintField(1, AUDIO_ENCODING_PCM),
      varintField(2, input.sampleRateHertz),
      doubleField(3, input.speakingRate),
    ),
  );
  return Buffer.concat([
    encodeGrpcMessage(config),
    encodeGrpcMessage(bytesField(2, stringField(1, input.text))),
  ]);
}

/** Splits a gRPC body into its messages; network chunks split them anywhere. */
export async function* readGrpcMessages(body: AsyncIterable<Uint8Array>) {
  let pending: Uint8Array[] = [];
  let received = 0;
  let needed = MESSAGE_HEADER_BYTES;
  for await (const chunk of body) {
    pending.push(chunk);
    received += chunk.byteLength;
    if (received < needed) continue;
    let rest = Buffer.concat(pending);
    needed = MESSAGE_HEADER_BYTES;
    while (rest.byteLength >= MESSAGE_HEADER_BYTES) {
      if (rest[0] !== 0) throw new Error("Unexpected compressed gRPC message.");
      const length = rest.readUInt32BE(1);
      if (length > MAX_MESSAGE_BYTES) throw new Error("gRPC message exceeded the size limit.");
      const end = MESSAGE_HEADER_BYTES + length;
      if (rest.byteLength < end) {
        needed = end;
        break;
      }
      yield rest.subarray(MESSAGE_HEADER_BYTES, end);
      rest = rest.subarray(end);
    }
    pending = [rest];
    received = rest.byteLength;
  }
  if (received > 0) throw new Error("The gRPC response ended inside a message.");
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    const byte = bytes[offset + index];
    if (byte === undefined) break;
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: offset + index + 1 };
  }
  throw new Error("Malformed speech message.");
}

/** The `audio_content` of a `StreamingSynthesizeResponse`, its only field so far. */
function decodeAudioContent(message: Uint8Array): Uint8Array {
  let audio: Uint8Array = new Uint8Array(0);
  let cursor = 0;
  while (cursor < message.byteLength) {
    const tag = readVarint(message, cursor);
    const wireType = tag.value & 7;
    let start = tag.next;
    let end: number;
    if (wireType === 0) end = readVarint(message, start).next;
    else if (wireType === 1) end = start + 8;
    else if (wireType === 5) end = start + 4;
    else if (wireType === 2) {
      const length = readVarint(message, start);
      start = length.next;
      end = start + length.value;
    } else throw new Error("Malformed speech message.");
    if (end > message.byteLength) throw new Error("Malformed speech message.");
    if (tag.value >>> 3 === 1 && wireType === 2) audio = message.subarray(start, end);
    cursor = end;
  }
  return audio;
}

const GRPC_ERROR_REASONS: Readonly<Record<string, SpeechSynthesisError["reason"]>> = {
  "5": "model-unavailable",
  "7": "rejected-key",
  "8": "rate-limit",
  "12": "model-unavailable",
  "16": "rejected-key",
};

/** Streams the raw PCM that Google speaks for `input`; aborting `signal` cancels the call. */
export async function* streamChirpAudio(
  dispatcher: Undici.Dispatcher,
  authHeaders: Readonly<Record<string, string>>,
  input: ChirpSynthesisRequest,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array, void, void> {
  const response = await loadUndici().request(STREAMING_SYNTHESIZE_URL, {
    method: "POST",
    dispatcher,
    signal,
    // The caller fails a stream that stalls. Undici's own HTTP/2 timers can throw uncaught.
    headersTimeout: 0,
    bodyTimeout: 0,
    headers: { ...authHeaders, "content-type": "application/grpc", te: "trailers" },
    body: encodeRequest(input),
  });
  if (response.statusCode !== 200) {
    await response.body.dump();
    const { statusCode } = response;
    throw chirpError(
      statusCode === 401 || statusCode === 403
        ? "rejected-key"
        : statusCode === 429
          ? "rate-limit"
          : "unavailable",
    );
  }
  for await (const message of readGrpcMessages(response.body)) yield decodeAudioContent(message);
  // A call that fails before any audio has its status in the headers instead.
  const status = { ...response.headers, ...response.trailers };
  const code = String(status["grpc-status"] ?? "");
  if (code !== "0")
    throw chirpError(GRPC_ERROR_REASONS[code] ?? "unavailable", status["grpc-message"]);
}
