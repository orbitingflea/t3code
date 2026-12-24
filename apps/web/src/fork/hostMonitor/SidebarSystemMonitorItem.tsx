import { useNavigate } from "@tanstack/react-router";
import { ActivityIcon } from "lucide-react";

import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../../components/ui/sidebar";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SYSTEM_MONITOR_LABEL } from "../forkCopy";

/** Sidebar footer button that opens the System monitor modal. */
export function SidebarSystemMonitorItem() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const open = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/system" });
  };
  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={SYSTEM_MONITOR_LABEL} onClick={open} size="icon">
            <ActivityIcon />
          </SidebarMenuButton>
        }
        label={SYSTEM_MONITOR_LABEL}
      />
    </SidebarMenuItem>
  );
}
