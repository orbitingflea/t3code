import type { ComponentProps, ReactNode } from "react";
import { EyeIcon, EyeOffIcon, type LucideIcon } from "lucide-react";

import { SettledThreadStatusLine, ThreadStatusLine } from "../../components/chat/ThreadStatusLine";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";
import { hiddenCopy, isHiddenShelfEnabled } from "./sidebarHidden";

type HiddenTextId = {
  [Id in keyof typeof SIDEBAR_HIDDEN_COPY]: (typeof SIDEBAR_HIDDEN_COPY)[Id] extends string
    ? Id
    : never;
}[keyof typeof SIDEBAR_HIDDEN_COPY];

/** The Hide wording in place of upstream's Settle wording. */
export function HiddenText({ id, children }: { id: HiddenTextId; children: ReactNode }) {
  return hiddenCopy()?.[id] ?? children;
}

type HiddenIconProps = ComponentProps<LucideIcon> & { readonly upstream: LucideIcon };

export function HideIcon({ upstream, ...props }: HiddenIconProps) {
  const Icon = isHiddenShelfEnabled() ? EyeOffIcon : upstream;
  return <Icon {...props} />;
}

export function UnhideIcon({ upstream, ...props }: HiddenIconProps) {
  const Icon = isHiddenShelfEnabled() ? EyeIcon : upstream;
  return <Icon {...props} />;
}

export function HiddenThreadStatusLine(props: ComponentProps<typeof SettledThreadStatusLine>) {
  const copy = hiddenCopy();
  if (copy === null) return <SettledThreadStatusLine {...props} />;
  return (
    <ThreadStatusLine
      icon={<EyeOffIcon />}
      label={copy.hiddenStatus}
      actionLabel={props.isUnsettling ? copy.unhidingStatus : copy.unhideAction}
      actionDisabled={props.actionDisabled}
      onAction={props.onAction}
    />
  );
}
