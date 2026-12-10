import type { MirrorRenderModePreference } from "@t3tools/contracts/fork/previewDomMirror";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const PREVIEW_RENDER_MODE_STORAGE_KEY = "t3code:fork:preview-render-mode";

const MirrorRenderModePreferenceSchema = Schema.Literals(["auto", "dom", "stream"]);

export function usePreviewRenderModePreference(): readonly [
  MirrorRenderModePreference,
  (next: MirrorRenderModePreference) => void,
] {
  const [mode, setMode] = useLocalStorage(
    PREVIEW_RENDER_MODE_STORAGE_KEY,
    "auto" as MirrorRenderModePreference,
    MirrorRenderModePreferenceSchema,
  );
  return [mode, setMode] as const;
}
