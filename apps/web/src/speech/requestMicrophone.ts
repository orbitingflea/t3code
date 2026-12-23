export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
  audioConstraints?: MediaTrackConstraints,
): Promise<MediaStream> {
  const buildAudio = (includeDevice: boolean): boolean | MediaTrackConstraints => {
    const device = includeDevice && microphoneId ? { deviceId: { exact: microphoneId } } : null;
    if (!audioConstraints) {
      return device ?? true;
    }
    return device ? { ...audioConstraints, ...device } : { ...audioConstraints };
  };
  const constraints: MediaStreamConstraints = { audio: buildAudio(true) };
  const open = async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
      const canDropDevice =
        Boolean(microphoneId) && (name === "OverconstrainedError" || name === "NotFoundError");
      const canDropConstraints = Boolean(audioConstraints) && name === "OverconstrainedError";
      if (!canDropDevice && !canDropConstraints) throw error;
      signal?.throwIfAborted();
      if (canDropDevice && audioConstraints) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: buildAudio(false) });
        } catch (fallbackError) {
          const fallbackName =
            typeof fallbackError === "object" && fallbackError !== null && "name" in fallbackError
              ? fallbackError.name
              : "";
          if (fallbackName !== "OverconstrainedError") throw fallbackError;
          signal?.throwIfAborted();
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    }
    if (signal?.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    return stream;
  };
  try {
    return await open();
  } catch (error) {
    const desktop = window.desktopBridge;
    if (
      signal?.aborted ||
      !(error instanceof DOMException) ||
      (error.name !== "NotFoundError" && error.name !== "NotReadableError") ||
      desktop?.getClientPlatform() !== "linux" ||
      !(await desktop.restartAudioService?.().catch(() => false))
    )
      throw error;
    signal?.throwIfAborted();
    return open();
  }
}
