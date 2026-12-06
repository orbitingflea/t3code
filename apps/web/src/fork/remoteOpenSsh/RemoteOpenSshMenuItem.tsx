import { formatRemoteOpenSshTarget } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { Settings2Icon } from "lucide-react";

import { MenuItem, MenuItemLabel, MenuSeparator } from "~/components/ui/menu";
import type { RemoteOpenState } from "~/remoteOpen";

import { REMOTE_OPEN_SSH_COPY as COPY } from "../forkCopy";

export function RemoteOpenSshMenuItem({
  remote,
  hasEditors,
  density,
}: {
  readonly remote: RemoteOpenState;
  readonly hasEditors: boolean;
  readonly density: "default" | "touch";
}) {
  const router = useRouter({ warn: false });
  if (remote.mode === "local-exec" || !hasEditors) return null;

  const label =
    remote.mode === "remote-links"
      ? `${COPY.activeMenuPrefix} ${formatRemoteOpenSshTarget(remote.host)}`
      : COPY.configureMenuItem;

  return (
    <>
      <MenuSeparator />
      <MenuItem
        density={density}
        onClick={() => {
          void router?.navigate({ to: "/settings/general", hash: "remote-open-ssh" });
        }}
      >
        <Settings2Icon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel className="max-w-56">{label}</MenuItemLabel>
      </MenuItem>
    </>
  );
}
