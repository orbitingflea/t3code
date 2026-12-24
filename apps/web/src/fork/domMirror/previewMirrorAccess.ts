import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PREVIEW_MIRROR_BASE_PATH } from "@t3tools/contracts/fork/previewDomMirror";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";

const previewMirrorAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_MIRROR_BASE_PATH });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-mirror-access:${environmentId}`)),
);

export function usePreviewMirrorAccess(
  environmentId: EnvironmentId,
  enabled: boolean,
): DeviceHubAccess | null {
  const result = useAtomValue(previewMirrorAccessAtom(environmentId));
  if (!enabled) return null;
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshPreviewMirrorAccess(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(previewMirrorAccessAtom(environmentId));
}
