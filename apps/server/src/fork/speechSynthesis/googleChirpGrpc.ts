import * as NodeHttp2 from "node:http2";
import type { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import * as Context from "effect/Context";

export const GOOGLE_TTS_ORIGIN = "https://texttospeech.googleapis.com";
export const GOOGLE_TTS_STREAMING_GRPC_PATH =
  "/google.cloud.texttospeech.v1.TextToSpeech/StreamingSynthesize";
export const MAX_GRPC_FRAME_BYTES = 8 * 1024 * 1024;
const AUDIO_ENCODING_PCM = 7;

export interface GoogleChirpStreamCall {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly frames: ReadonlyArray<Uint8Array>;
}

export interface GoogleChirpStreamEnd {
  readonly httpStatus?: number | undefined;
  readonly grpcStatus?: string | undefined;
  readonly grpcMessage?: string | undefined;
}

export interface GoogleChirpStreamHandle {
  readonly onData: (listener: (chunk: Uint8Array) => void) => void;
  readonly onEnd: (listener: (status: GoogleChirpStreamEnd) => void) => void;
  readonly onError: (listener: (error: unknown) => void) => void;
  readonly close: () => void;
}

export const GoogleChirpStreamingTransport = Context.Reference<
  ((call: GoogleChirpStreamCall) => GoogleChirpStreamHandle) | undefined
>("t3/fork/speechSynthesis/GoogleChirpStreamingTransport", {
  defaultValue: () => undefined,
});

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Uint8Array.from(out);
}

function encodeBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(payload.byteLength),
    payload,
  ]);
}

function encodeStringField(fieldNumber: number, value: string): Uint8Array {
  return encodeBytesField(fieldNumber, new TextEncoder().encode(value));
}

function encodeVarintField(fieldNumber: number, value: number): Uint8Array {
  return concatBytes([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function encodeDoubleField(fieldNumber: number, value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return concatBytes([encodeVarint((fieldNumber << 3) | 1), bytes]);
}

export function encodeGrpcFrame(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  frame[0] = 0;
  new DataView(frame.buffer).setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let cursor = offset;
  while (cursor < bytes.byteLength && shift < 35) {
    const byte = bytes[cursor++]!;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: cursor };
    shift += 7;
  }
  return null;
}

export function decodeStreamingSynthesizeResponseAudio(payload: Uint8Array): Uint8Array | null {
  let cursor = 0;
  let audio: Uint8Array | null = null;
  while (cursor < payload.byteLength) {
    const tag = readVarint(payload, cursor);
    if (!tag) return null;
    cursor = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 2) {
      const length = readVarint(payload, cursor);
      if (!length || length.next + length.value > payload.byteLength) return null;
      const slice = payload.subarray(length.next, length.next + length.value);
      cursor = length.next + length.value;
      if (fieldNumber === 1) {
        audio = audio ? concatBytes([audio, slice]) : slice;
      }
    } else if (wireType === 0) {
      const skipped = readVarint(payload, cursor);
      if (!skipped) return null;
      cursor = skipped.next;
    } else if (wireType === 1) {
      if (cursor + 8 > payload.byteLength) return null;
      cursor += 8;
    } else if (wireType === 5) {
      if (cursor + 4 > payload.byteLength) return null;
      cursor += 4;
    } else {
      return null;
    }
  }
  return audio;
}

export function encodeStreamingSynthesizeRequests(input: {
  readonly languageCode: string;
  readonly voiceName: string;
  readonly sampleRateHertz: number;
  readonly speakingRate: number;
  readonly text: string;
}): ReadonlyArray<Uint8Array> {
  const voice = concatBytes([
    encodeStringField(1, input.languageCode),
    encodeStringField(2, input.voiceName),
  ]);
  const audioConfig = concatBytes([
    encodeVarintField(1, AUDIO_ENCODING_PCM),
    encodeVarintField(2, input.sampleRateHertz),
    encodeDoubleField(3, input.speakingRate),
  ]);
  const streamingConfig = concatBytes([
    encodeBytesField(1, voice),
    encodeBytesField(4, audioConfig),
  ]);
  return [
    encodeGrpcFrame(encodeBytesField(1, streamingConfig)),
    encodeGrpcFrame(encodeBytesField(2, encodeStringField(1, input.text))),
  ];
}

export function mapGrpcErrorReason(status: GoogleChirpStreamEnd): SpeechSynthesisError["reason"] {
  const grpcCode = status.grpcStatus?.trim();
  if (grpcCode === "7" || grpcCode === "16") return "rejected-key";
  if (grpcCode === "8") return "rate-limit";
  if (grpcCode === "5" || grpcCode === "12") return "model-unavailable";
  if (status.httpStatus === 401 || status.httpStatus === 403) return "rejected-key";
  if (status.httpStatus === 429) return "rate-limit";
  return "unavailable";
}

function headerText(value: string | string[] | number | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value[0];
  return undefined;
}

export function createGoogleChirpHttp2Transport() {
  let http2Session: NodeHttp2.ClientHttp2Session | undefined;
  let activeStreams = 0;

  const getSession = (): NodeHttp2.ClientHttp2Session => {
    if (http2Session && !http2Session.closed && !http2Session.destroyed) {
      return http2Session;
    }
    const session = NodeHttp2.connect(GOOGLE_TTS_ORIGIN);
    session.unref();
    activeStreams = 0;
    const clear = () => {
      if (http2Session === session) {
        http2Session = undefined;
        activeStreams = 0;
      }
    };
    session.once("close", clear);
    session.once("goaway", clear);
    session.on("error", clear);
    http2Session = session;
    return session;
  };

  const openStream = (call: GoogleChirpStreamCall): GoogleChirpStreamHandle => {
    const session = getSession();
    if (activeStreams++ === 0) session.ref();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (http2Session === session && --activeStreams <= 0) {
        activeStreams = 0;
        session.unref();
      }
    };
    const stream = session.request({
      ":method": "POST",
      ":path": call.path,
      ...call.headers,
    });
    stream.once("close", release);
    stream.once("error", release);
    let httpStatus: number | undefined;
    let grpcStatus: string | undefined;
    let grpcMessage: string | undefined;
    let responseFailed = false;
    const captureHeaders = (headers: NodeHttp2.IncomingHttpHeaders) => {
      const status = headerText(headers[":status"]);
      if (status) {
        const parsed = Number(status);
        if (Number.isFinite(parsed)) {
          httpStatus = parsed;
          if (parsed < 200 || parsed >= 300) responseFailed = true;
        }
      }
      const code = headerText(headers["grpc-status"]);
      if (code !== undefined) {
        grpcStatus = code;
        if (code.trim() !== "0") responseFailed = true;
      }
      const message = headerText(headers["grpc-message"]);
      if (message !== undefined) {
        try {
          grpcMessage = decodeURIComponent(message);
        } catch {
          grpcMessage = message;
        }
      }
    };
    stream.on("response", captureHeaders);
    stream.on("trailers", captureHeaders);
    for (const frame of call.frames) {
      stream.write(frame);
    }
    stream.end();

    return {
      onData: (listener) => {
        stream.on("data", (chunk: Buffer | Uint8Array) => {
          if (responseFailed) return;
          listener(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
        });
      },
      onEnd: (listener) => {
        stream.once("end", () => {
          listener({ httpStatus, grpcStatus, grpcMessage });
        });
      },
      onError: (listener) => {
        stream.once("error", listener);
      },
      close: () => {
        if (!stream.destroyed && !stream.closed) {
          stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
        }
      },
    };
  };

  const close = () => {
    if (http2Session && !http2Session.closed && !http2Session.destroyed) {
      http2Session.close();
    }
    http2Session = undefined;
  };

  return { openStream, close };
}
