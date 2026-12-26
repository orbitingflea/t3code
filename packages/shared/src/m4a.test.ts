import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as HostProcess from "./HostProcess.ts";
import { makeVoiceDecoder } from "./m4a.ts";
import { SpawnExecutableResolution } from "./shell.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const shortM4a = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
const oversizedM4a = new Uint8Array(24);
oversizedM4a.set(shortM4a);
const shortPcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

describe("makeVoiceDecoder", () => {
  it.live.skipIf(windowsHost)(
    "stops an oversized decoder that ignores SIGTERM and releases its permits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const node = yield* HostProcess.ExecutablePath;
        const dir = yield* fs.makeTempDirectoryScoped();
        const fakeFfmpeg = path.join(dir, "fake-ffmpeg");
        const script = [
          "#!/bin/sh",
          `exec "${node}" -e '`,
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          'const inputPath = process.argv[process.argv.indexOf("-i") + 1];',
          "if (fs.readFileSync(inputPath).length > 16) {",
          "  const chunk = Buffer.alloc(65536);",
          "  for (let i = 0; i < 64; i += 1) fs.writeSync(1, chunk);",
          "} else {",
          "  fs.writeSync(1, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));",
          "}",
          `' -- "$@"`,
        ].join("\n");
        yield* fs.writeFileString(fakeFfmpeg, script);
        yield* fs.chmod(fakeFfmpeg, 0o755);

        const decodeVoice = yield* makeVoiceDecoder;
        const decode = (audio: Uint8Array) =>
          decodeVoice(audio, 64).pipe(
            Effect.provideService(SpawnExecutableResolution, async () => fakeFfmpeg),
          );

        assert.isTrue(Option.isNone(yield* decode(oversizedM4a)));
        assert.isTrue(Option.isNone(yield* decode(oversizedM4a)));
        const decoded = yield* decode(shortM4a);
        assert.isTrue(Option.isSome(decoded));
        if (Option.isSome(decoded)) {
          assert.deepStrictEqual(new Uint8Array(decoded.value), shortPcm);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
