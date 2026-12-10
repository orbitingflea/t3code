import type { MirrorRenderModePreference } from "@t3tools/contracts/fork/previewDomMirror";

import {
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "~/components/ui/menu";
import { PREVIEW_RENDER_MODE_COPY } from "../forkCopy";
import { usePreviewRenderModePreference } from "./renderModePreference";

const RENDER_MODE_OPTIONS: ReadonlyArray<{
  readonly value: MirrorRenderModePreference;
  readonly label: string;
}> = [
  { value: "auto", label: PREVIEW_RENDER_MODE_COPY.auto },
  { value: "dom", label: PREVIEW_RENDER_MODE_COPY.dom },
  { value: "stream", label: PREVIEW_RENDER_MODE_COPY.stream },
];

export function PreviewRenderModeMenuGroup(props: { readonly disabled?: boolean }) {
  const [mode, setMode] = usePreviewRenderModePreference();
  return (
    <MenuSub>
      <MenuSubTrigger disabled={props.disabled}>
        {PREVIEW_RENDER_MODE_COPY.menuLabel}
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup
          value={mode}
          onValueChange={(value) => setMode(value as MirrorRenderModePreference)}
        >
          {RENDER_MODE_OPTIONS.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}
