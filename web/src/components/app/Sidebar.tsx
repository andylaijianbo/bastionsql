import { useTranslation } from "react-i18next";
import { Link } from "@tanstack/react-router";
import { Shield } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "../ui/sidebar";
import { Avatar, AvatarFallback } from "../ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { cn } from "../../lib/utils";
import type { AccountInfo } from "../../api/client";
import { tabPath, type TabId } from "./route";
import type { NavGroup } from "./types";

interface AppSidebarProps {
  navGroups: NavGroup[];
  activeTab: TabId;
  account: AccountInfo;
  onNavigate: (tab: TabId) => void;
  onLogout: () => void;
}

function BrandHeader() {
  const { t } = useTranslation();
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton size="lg" tooltip={isMobile ? undefined : "BastionSQL"} className="gap-2.5 data-[state=open]:bg-sidebar-accent" asChild>
          <Link to="/overview" onClick={() => setOpenMobile(false)}>
            <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
              <Shield className="size-4" />
            </div>
            <span className="truncate text-sm font-semibold tracking-tight">BastionSQL</span>
          </Link>
        </SidebarMenuButton>
        {isMobile && (
          <SidebarTrigger
            label={t("common.toggleSidebar")}
            className="absolute end-1 top-1.5 size-8 group-data-[collapsible=icon]:hidden"
          />
        )}
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export default function AppSidebar({
  navGroups,
  activeTab,
  account,
  onNavigate,
  onLogout,
}: AppSidebarProps) {
  const { t } = useTranslation();
  const { isMobile, setOpenMobile } = useSidebar();
  const initials = (account.id || account.name || "U").slice(0, 2).toUpperCase();

  return (
    <Sidebar collapsible="icon" variant="inset" mobileTitle={t("common.mainNavigation")}>
      <SidebarHeader className="px-0 py-1">
        <BrandHeader />
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label={t("common.mainNavigation")}>
          {navGroups.map((grp) => (
            <SidebarGroup key={grp.group} className="px-1.5 py-1">
              <SidebarGroupLabel>{grp.group}</SidebarGroupLabel>
              <SidebarMenu>
                {grp.items.map((item) => {
                  const active = activeTab === item.id;
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={isMobile ? undefined : item.label}
                        className={cn(
                          "text-[13px]",
                          active && "bg-sidebar-primary/15 text-sidebar-primary hover:bg-sidebar-primary/20 hover:text-sidebar-primary data-[active=true]:bg-sidebar-primary/15 data-[active=true]:text-sidebar-primary"
                        )}
                      >
                        <Link
                          to={tabPath(item.id)}
                          data-tab={item.id}
                          aria-current={active ? "page" : undefined}
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(item.id);
                            if (isMobile) setOpenMobile(false);
                          }}
                        >
                          {item.icon}
                          <span>{item.label}</span>
                        </Link>
                      </SidebarMenuButton>
                      {item.badge && (
                        <SidebarMenuBadge className="bg-[var(--warning-soft)] text-[var(--warning-fg)] rounded-md group-data-[collapsible=icon]:hidden">
                          {item.badge}
                        </SidebarMenuBadge>
                      )}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton size="lg" className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground">
                  <Avatar className="h-8 w-8 rounded-lg">
                    <AvatarFallback className="rounded-lg bg-sidebar-primary/15 font-mono text-xs font-semibold text-sidebar-primary">
                      {initials}
                    </AvatarFallback>
                  </Avatar>
                  <div className="grid flex-1 text-start text-sm leading-tight">
                    <span className="truncate font-semibold">{account.id}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{account.roles.join(", ")}</span>
                  </div>
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                className="w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-lg"
                side={isMobile ? "bottom" : "right"}
                align="end"
                sideOffset={4}
              >
                <DropdownMenuLabel className="p-0 font-normal">
                  <div className="flex items-center gap-2 px-1 py-1.5 text-start text-sm">
                    <Avatar className="h-8 w-8 rounded-lg">
                      <AvatarFallback className="rounded-lg bg-sidebar-primary/15 font-mono text-xs font-semibold text-sidebar-primary">
                        {initials}
                      </AvatarFallback>
                    </Avatar>
                    <div className="grid flex-1 text-start text-sm leading-tight">
                      <span className="truncate font-semibold">{account.name || account.id}</span>
                      <span className="truncate font-mono text-xs text-muted-foreground">{account.id}</span>
                    </div>
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onLogout}>
                  {t("common.signOut")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
