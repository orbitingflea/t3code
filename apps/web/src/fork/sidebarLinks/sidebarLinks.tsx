import * as Schema from "effect/Schema";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useIssuesSupported, usePullRequestsSupported } from "~/state/environments";

import { useControlDefaults, useHasControlDefaults } from "../controlDefaults";
import { SIDEBAR_LINKS_COPY as COPY } from "../forkCopy";

/** This device's choice to show the sidebar Pull requests and Issues buttons. */
export const SIDEBAR_LINKS_SHOWN_STORAGE_KEY = "t3code:fork:sidebar-pull-requests-and-issues-shown";
export const SIDEBAR_LINKS_SHOWN_DEFAULT = false;

const useSidebarLinksShown = () =>
  useLocalStorage(SIDEBAR_LINKS_SHOWN_STORAGE_KEY, SIDEBAR_LINKS_SHOWN_DEFAULT, Schema.Boolean);

/**
 * Returns whether each link is supported and shown. Supported links show when defaults are "off".
 * Otherwise, and while "unknown" until server config loads, they follow this device's switch.
 */
export function useSidebarUtilityLinks(): {
  readonly pullRequests: boolean;
  readonly issues: boolean;
} {
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const defaults = useControlDefaults();
  const [turnedOn] = useSidebarLinksShown();
  const shown = defaults === "off" || turnedOn;
  return { pullRequests: pullRequestsSupported && shown, issues: issuesSupported && shown };
}

/** Settings > General > Sidebar switch for Pull requests and Issues. Renders only where they are hidden by default. */
export function SidebarPullRequestsAndIssuesSetting() {
  const setting = useSearchableSetting();
  const hiddenByDefault = useHasControlDefaults();
  const [turnedOn, setTurnedOn] = useSidebarLinksShown();
  if (!hiddenByDefault) return null;
  return (
    <SettingsRow
      {...setting("sidebar-pull-requests-issues")}
      description={COPY.description}
      resetAction={
        turnedOn !== SIDEBAR_LINKS_SHOWN_DEFAULT ? (
          <SettingResetButton
            ariaLabel={COPY.reset}
            onClick={() => setTurnedOn(SIDEBAR_LINKS_SHOWN_DEFAULT)}
          />
        ) : null
      }
      control={
        <Switch
          checked={turnedOn}
          onCheckedChange={(checked) => setTurnedOn(Boolean(checked))}
          aria-label={COPY.switchLabel}
        />
      }
    />
  );
}
