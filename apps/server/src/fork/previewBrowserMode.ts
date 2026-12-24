import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PreviewBrowserMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { fullChromeRelease } from "./previewChrome.ts";

// "native" runs upstream's chrome-headless-shell. On Linux and Windows, "xvfb" runs full Chrome for
// Testing. On Linux with Xvfb, Chrome opens its window on a private Xvfb display. On Windows, and on
// Linux without Xvfb, it runs headless. Both installs stay on disk.

/** The selected mode; reads that fail count as native. */
const selectedMode = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  return settings.getSettings.pipe(
    Effect.map((current): PreviewBrowserMode => current.previewBrowserMode),
    Effect.orElseSucceed((): PreviewBrowserMode => "native"),
  );
});

/** Whether the selected mode runs full Chrome on a private Xvfb display. */
export const usesDisplay = (mode: PreviewBrowserMode) => mode === "xvfb";

/** Whether the configured preview browser mode runs on a private Xvfb display. */
export const displayEnabled = Effect.map(selectedMode, (mode) => Effect.map(mode, usesDisplay));

/**
 * The returned `executable` and `installed` read the mode at each call and use its browser.
 * `executable` installs it when missing. `installed` only checks.
 */
export const make = Effect.fn("previewBrowserMode.make")(function* (
  baseDir: string,
  mode: Effect.Effect<PreviewBrowserMode>,
) {
  const shell = PreviewBrowser.previewBrowserRelease(
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const native = yield* PreviewBrowser.makePreviewBrowser({ baseDir, release: shell });
  const full = shell && fullChromeRelease(shell.platform);
  // macOS has no Chrome for Testing build T3 can unpack, so both modes use the shell there.
  const xvfb = full ? yield* PreviewBrowser.makePreviewBrowser({ baseDir, release: full }) : native;
  const browser = mode.pipe(Effect.map((selected) => (usesDisplay(selected) ? xvfb : native)));
  return PreviewBrowser.PreviewBrowser.of({
    executable: Effect.flatMap(browser, (selected) => selected.executable),
    installed: Effect.flatMap(browser, (selected) => selected.installed),
  });
});

export const layer = Layer.effect(
  PreviewBrowser.PreviewBrowser,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* make(config.baseDir, yield* selectedMode);
  }),
);

/** Runs `restart` after each change of mode, so open preview tabs close and the next one starts in the new mode. */
export const restartOnChange = Effect.fn("previewBrowserMode.restartOnChange")(function* (
  restart: () => Promise<void>,
) {
  const settings = yield* ServerSettingsService;
  const changes = yield* settings.subscribeChanges;
  const mode = yield* selectedMode;
  yield* Stream.concat(
    Stream.fromEffect(mode),
    Stream.map(changes, (current) => current.previewBrowserMode),
  ).pipe(
    Stream.changes,
    Stream.drop(1),
    Stream.runForEach(() => Effect.promise(restart)),
    Effect.forkScoped,
  );
});
