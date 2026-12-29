<<<<<<< 23a79087045ee72934570b5ba94b4dac39175eb3
import { T, useGT, useMessages, Var } from "gt-react";
import { ActivityIcon, ChartNoAxesColumnIcon, ChevronDownIcon } from "lucide-react";
import { NAVIGATION_ENTRIES_RESET_LABEL } from "../../fork/forkCopy";
import {
  SIDEBAR_NAVIGATION_ENTRIES as OPTIONAL_NAVIGATION_ENTRIES,
  SIDEBAR_NAVIGATION_ENTRY_LABELS as NAVIGATION_ENTRY_LABELS,
} from "../../fork/sidebarLinks/navigationEntries";
=======
import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ChartNoAxesColumnIcon, ChevronDownIcon } from "lucide-react";
>>>>>>> aae64735d03122bc0fe0825beccc5518ce1a87de
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const NAVIGATION_ENTRY_ICONS = {
  pullRequests: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  usage: ChartNoAxesColumnIcon,
  system: ActivityIcon,
} as const;

export function SidebarNavigationSettings() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const setting = useSearchableSetting();
<<<<<<< 23a79087045ee72934570b5ba94b4dac39175eb3
  const [hidden, setHidden, { changed, reset, showsAll }] = useHiddenNavigationEntries();
  const visibleCount = OPTIONAL_NAVIGATION_ENTRIES.filter(
    (entry) => !hidden.includes(entry),
  ).length;
=======
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const visible = OPTIONAL_NAVIGATION_ENTRIES.filter((entry) => !hidden.includes(entry));
  const summary =
    visible.length > 0
      ? new Intl.ListFormat(locale, { type: "conjunction", style: "narrow" }).format(
          visible.map((entry) => m(NAVIGATION_ENTRY_LABELS[entry])),
        )
      : gt`None`;
>>>>>>> aae64735d03122bc0fe0825beccc5518ce1a87de
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose which links appear in the sidebar. Settings always stays visible. Saved on this
          device.
        </T>
      }
      resetAction={
        changed ? (
          <SettingResetButton
            ariaLabel={showsAll ? gt`Show all navigation entries` : NAVIGATION_ENTRIES_RESET_LABEL}
            onClick={reset}
          />
        ) : null
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-auto sm:max-w-80"
                aria-label={gt`Navigation entries: ${{ views: summary }}`}
              />
            }
          >
            <span className="truncate">{summary}</span>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {OPTIONAL_NAVIGATION_ENTRIES.map((entry) => {
              const Icon = NAVIGATION_ENTRY_ICONS[entry];
              const label = m(NAVIGATION_ENTRY_LABELS[entry]);
              return (
                <MenuCheckboxItem
                  key={entry}
                  indicatorPlacement="end"
                  checked={!hidden.includes(entry)}
                  onCheckedChange={(checked) =>
                    setHidden((current) =>
                      checked ? current.filter((value) => value !== entry) : [...current, entry],
                    )
                  }
                >
                  <span className="flex items-center gap-2">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{label}</span>
                  </span>
                </MenuCheckboxItem>
              );
            })}
          </MenuPopup>
        </Menu>
      }
    />
  );
}
