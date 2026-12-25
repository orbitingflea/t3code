import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";
import {
  createEnvironmentTranscriber,
  createGrantedRouteTranscriber,
} from "./environmentTranscriber";

it("never uploads a recording whose grant changed while the phone decoded it", async () => {
  let grant = 1;
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<Uint8Array>();
  const upload = vi.fn(async () => "hello");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => grant === 1,
    prepare: async () => "en",
    decode: () => {
      decoding.resolve();
      return decoded.promise;
    },
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const transcription = recording.transcribe("file:///draft.m4a", options);
  await decoding.promise;
  grant++;
  decoded.resolve(new Uint8Array([0, 128, 0, 64]));
  await expect(transcription).rejects.toMatchObject({ code: "cancelled" });
  expect(upload).not.toHaveBeenCalled();
});

it("uploads the decoded 16-bit samples only after the recording is finished", async () => {
  const upload = vi.fn(async (pcm: SpeechUpload) => {
    expect(pcm).toEqual({ s16le: new Uint8Array([0, 128, 0, 64]) });
    return "hello";
  });
  const ready = Promise.withResolvers<string>();
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: () => ready.promise,
    decode: async () => new Uint8Array([255, 0, 128, 0, 64, 255]).subarray(1, 5),
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start?.("file:///draft.m4a", options);
  expect(upload).not.toHaveBeenCalled();
  ready.resolve("en");
  await starting;
  expect(recording.locale).toBe("en");
  expect(upload).not.toHaveBeenCalled();
  await expect(recording.transcribe("file:///draft.m4a", options)).resolves.toBe("hello");
});

it("uploads an odd-length M4A intact and rechecks the grant after reading it", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  let granted = true;
  const upload = vi.fn(async () => "hello");
  const decode = vi.fn();
  const readM4a = vi.fn(async () => bytes);
  const transcriber = createEnvironmentTranscriber({
    canSend: () => granted,
    prepare: async () => "en",
    readM4a,
    decode,
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  await recording.transcribe("file:///voice.m4a", options);
  expect(upload).toHaveBeenCalledWith({ m4a: bytes }, options.signal);
  readM4a.mockImplementationOnce(async () => {
    granted = false;
    return bytes;
  });
  await expect(recording.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
    code: "cancelled",
  });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(decode).not.toHaveBeenCalled();
});

it("retries a retained recording after a disconnect on a new connection and rejects grant changes", async () => {
  let grant: { id: string } | null = { id: "g1" };
  let connectionId = 1;
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<Uint8Array>();
  const makeRoute = (id: number) => ({
    transcriber: () =>
      createEnvironmentTranscriber({
        canSend: () => grant?.id === "g1" && connectionId === id,
        prepare: async () => "en",
        decode: () =>
          id === 1
            ? (decoding.resolve(), decoded.promise)
            : Promise.resolve(new Uint8Array([0, 0])),
        upload: async () => "recovered",
      }),
  });
  let route: ReturnType<typeof makeRoute> | { transcriber: null } = makeRoute(1);
  const deleted: Array<string> = [];
  const commits: Array<string> = [];
  const wrap = () =>
    grant
      ? createGrantedRouteTranscriber({
          grant,
          route,
          createTranscriber: (r) => r.transcriber?.() ?? null,
          readGrant: () => grant,
          readRoute: () => route,
        })
      : null;
  const controller = new VoiceInputController({
    retryFailedRecording: true,
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: vi.fn(),
      stop: async () => {},
    },
    getTranscriber: wrap,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({ ownerKey: "draft", text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => commits.push(text),
    onStateChange: () => {},
  });

  await controller.start();
  const stopping = controller.stop();
  await decoding.promise;
  connectionId = 0;
  route = { transcriber: null };
  decoded.resolve(new Uint8Array([0, 0]));
  await stopping;
  expect(controller.currentState).toMatchObject({
    phase: "error",
    errorCode: "transcription-failed",
    retainsRecording: true,
  });
  expect(deleted).toEqual([]);

  connectionId = 2;
  route = makeRoute(2);
  await controller.start();
  expect(commits).toEqual(["recovered"]);
  expect(deleted).toEqual(["file:///voice.m4a"]);

  const prepared = await wrap()!.prepare({ signal: new AbortController().signal });
  grant = { id: "g2" };
  route = makeRoute(3);
  await expect(
    prepared.transcribe("file:///voice.m4a", { signal: new AbortController().signal }),
  ).rejects.toMatchObject({
    code: "cancelled",
  });
});
