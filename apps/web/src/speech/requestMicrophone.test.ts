import { expect, it, vi } from "vite-plus/test";
import { requestMicrophone } from "./requestMicrophone";

function setup(input: {
  readonly getUserMedia: ReturnType<typeof vi.fn>;
  readonly platform?: string;
  readonly restartAudioService?: () => Promise<boolean>;
}) {
  const navigator = vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: { getUserMedia: input.getUserMedia },
  } as unknown as Navigator);
  vi.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => input.platform ?? "linux",
      ...(input.restartAudioService ? { restartAudioService: input.restartAudioService } : {}),
    },
  });
  return {
    [Symbol.dispose]() {
      navigator.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it.each(["NotFoundError"])("reopens the Linux desktop microphone once after %s", async (name) => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", name))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  expect(await requestMicrophone("")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([[{ audio: true }], [{ audio: true }]]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});

it("applies optional audio constraints and falls back from device to constraints to plain audio", async () => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Missing device", "OverconstrainedError"))
    .mockRejectedValueOnce(new DOMException("Unsupported AEC", "OverconstrainedError"))
    .mockResolvedValue(stream);
  using _env = setup({ getUserMedia, platform: "win32" });
  expect(
    await requestMicrophone("mic-1", undefined, {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }),
  ).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([
    [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          deviceId: { exact: "mic-1" },
        },
      },
    ],
    [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      },
    ],
    [{ audio: true }],
  ]);
});

it("preserves Linux desktop audio-service restart when audioConstraints hits NotFoundError", async () => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", "NotFoundError"))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  const constraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  expect(await requestMicrophone("", undefined, constraints)).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([[{ audio: constraints }], [{ audio: constraints }]]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});
