// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
(async () => {
  const { parentPort, workerData } = await import("node:worker_threads");
  const { createRequire } = await import("node:module");
  let session;
  let ort;
  let outputName;
  try {
    ort = createRequire(workerData.baseUrl)("onnxruntime-node");
    ort.env.logLevel = "error";
    session = await ort.InferenceSession.create(workerData.modelPath, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      executionMode: "sequential",
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      // x64 CPUs without VNNI overflow on int8 weights, distorting scores toward zero.
      extra: { session: { x64quantprecision: "1" } },
    });
    if (!session.inputNames.includes("input_features") || session.outputNames.length === 0) {
      throw new Error("smart turn model inputs or outputs do not match the contract");
    }
    outputName = session.outputNames[0];
  } catch (error) {
    parentPort.postMessage({ type: "failed", error: String(error?.message ?? error) });
    return;
  }

  parentPort.postMessage({ type: "ready" });

  parentPort.on("message", async ({ id, features }) => {
    try {
      const input = new ort.Tensor("float32", features, [
        1,
        workerData.numMels,
        workerData.numFrames,
      ]);
      const out = await session.run({ input_features: input });
      const tensor = out[outputName];
      if (!tensor || tensor.type !== "float32" || tensor.data.length !== 1) {
        throw new Error(`expected one float32 value in output ${outputName}`);
      }
      const probability = tensor.data[0];
      if (!(probability >= 0 && probability <= 1)) {
        throw new Error("smart turn model output is not a probability");
      }
      parentPort.postMessage({ type: "prediction", id, probability });
    } catch (error) {
      parentPort.postMessage({ type: "error", id, error: String(error?.message ?? error) });
    }
  });
})();
