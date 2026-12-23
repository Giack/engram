"use client";

import { usePathname } from "next/navigation";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { ThemeToggle } from "@/components/theme-toggle";

const PAGE_TITLES: Record<string, string> = {
  "/dashboard": "Overview",
  "/projects": "Projects",
  "/memories": "Memories",
  "/api-keys": "API keys",
  "/members": "Members",
  "/settings": "Settings",
};

export function DashboardHeader(): React.ReactElement {
  const pathname = usePathname();
  const title =
    PAGE_TITLES[pathname] ??
    Object.entries(PAGE_TITLES).find(([path]) =>
      pathname.startsWith(`${path}/`),
    )?.[1] ??
    "Dashboard";

  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-2 border-b bg-background/80 px-4 backdrop-blur-md">
      <div className="flex items-center gap-2">
        <SidebarTrigger className="-ml-1" />
        <Separator orientation="vertical" className="mr-1 h-4" />
        <div className="flex items-center gap-1.5 text-sm">
          <span className="hidden text-muted-foreground sm:inline">Engram</span>
          <span className="hidden text-muted-foreground/50 sm:inline">/</span>
          <span className="font-medium text-foreground">{title}</span>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <ThemeToggle />
      </div>
    </header>
  );
}
