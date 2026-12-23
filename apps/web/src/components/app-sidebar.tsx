"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import {
  Brain,
  Check,
  ChevronsUpDown,
  FolderKanban,
  KeyRound,
  Layers,
  LayoutDashboard,
  Loader2,
  LogOut,
  Plus,
  Settings,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  SidebarSeparator,
} from "@/components/ui/sidebar";

const NAV_ITEMS = [
  { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
  { href: "/projects", label: "Projects", icon: FolderKanban },
  { href: "/memories", label: "Memories", icon: Brain },
  { href: "/api-keys", label: "API keys", icon: KeyRound },
  { href: "/members", label: "Members", icon: Users },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

export interface SidebarWorkspaceOption {
  organizationId: string;
  name: string;
  slug: string;
  role: string;
  plan: string;
}

interface AppSidebarProps {
  user: {
    email: string;
    name?: string | null;
  };
  workspace: {
    id: string;
    externalOrgId: string;
    slug: string;
    name: string;
    plan: string;
    role: string;
  };
  workspaces: SidebarWorkspaceOption[];
}

function slugifyWorkspace(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function AppSidebar({
  user,
  workspace,
  workspaces,
}: AppSidebarProps): React.ReactElement {
  const pathname = usePathname();
  const router = useRouter();

  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [creating, setCreating] = useState(false);

  const initials = (user.name || user.email)
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

  async function switchWorkspace(orgId: string, name: string): Promise<void> {
    if (orgId === workspace.externalOrgId || switchingId) return;
    setSwitchingId(orgId);
    try {
      const { error } = await authClient.organization.setActive({
        organizationId: orgId,
      });
      if (error) {
        toast.error(error.message || "Failed to switch workspace");
        return;
      }
      toast.success(`Switched to ${name}`);
      router.refresh();
    } catch {
      toast.error("Network error while switching workspace");
    } finally {
      setSwitchingId(null);
    }
  }

  function openCreateDialog(): void {
    setNewName("");
    setNewSlug("");
    setSlugTouched(false);
    setCreateOpen(true);
  }

  function handleNameChange(value: string): void {
    setNewName(value);
    if (!slugTouched) {
      setNewSlug(slugifyWorkspace(value));
    }
  }

  async function onCreateWorkspace(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const trimmedName = newName.trim();
    const trimmedSlug = newSlug.trim().toLowerCase();
    if (!trimmedName || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(trimmedSlug)) {
      toast.error("Enter a valid workspace name and lowercase slug");
      return;
    }

    setCreating(true);
    try {
      const { error } = await authClient.organization.create({
        name: trimmedName,
        slug: trimmedSlug,
      });
      if (error) {
        toast.error(error.message || "Failed to create workspace");
        return;
      }
      toast.success(`Workspace "${trimmedName}" created`);
      setCreateOpen(false);
      router.refresh();
    } catch {
      toast.error("Network error while creating workspace");
    } finally {
      setCreating(false);
    }
  }

  async function signOut(): Promise<void> {
    const { error } = await authClient.signOut();
    if (error) {
      toast.error(error.message || "Sign-out failed");
      return;
    }
    router.push("/sign-in");
    router.refresh();
  }

  return (
    <>
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <SidebarMenuButton
                      size="lg"
                      tooltip={workspace.name}
                      className="data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground"
                    />
                  }
                >
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                    <Layers className="size-4" />
                  </div>
                  <div className="grid flex-1 text-left text-sm leading-tight">
                    <span className="truncate font-semibold tracking-tight">
                      {workspace.name}
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {workspace.slug} · {workspace.role}
                    </span>
                  </div>
                  <ChevronsUpDown className="ml-auto size-4 text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="bottom"
                  align="start"
                  className="w-64"
                >
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                      Workspaces
                    </DropdownMenuLabel>
                    {workspaces.map((ws) => {
                      const isActive =
                        ws.organizationId === workspace.externalOrgId;
                      return (
                        <DropdownMenuItem
                          key={ws.organizationId}
                          disabled={switchingId === ws.organizationId}
                          onClick={() =>
                            void switchWorkspace(ws.organizationId, ws.name)
                          }
                          className="flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium">
                              {ws.name}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                              <span className="truncate font-mono">
                                {ws.slug}
                              </span>
                              <Badge
                                variant="outline"
                                className="h-4 px-1 text-[10px]"
                              >
                                {ws.role}
                              </Badge>
                            </div>
                          </div>
                          {isActive ? (
                            <Check className="size-4 shrink-0 text-primary" />
                          ) : null}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={openCreateDialog}>
                    <Plus className="size-4" />
                    <span>Create workspace</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarSeparator />

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>Workspace</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active =
                    pathname === item.href ||
                    pathname.startsWith(`${item.href}/`);
                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        isActive={active}
                        tooltip={item.label}
                        render={<Link href={item.href} />}
                      >
                        <Icon />
                        <span>{item.label}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>

        <SidebarSeparator />

        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <SidebarMenuButton
                      size="lg"
                      className="data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground"
                    />
                  }
                >
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted text-xs font-medium text-foreground">
                    {initials || "U"}
                  </div>
                  <div className="grid flex-1 text-left text-sm leading-tight">
                    <span className="truncate font-medium">
                      {user.name || user.email}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {user.email}
                    </span>
                  </div>
                  <ChevronsUpDown className="ml-auto size-4 text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="start"
                  className="w-60"
                >
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="font-normal">
                      <div className="flex flex-col gap-0.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {user.name || user.email}
                        </span>
                        <span className="truncate text-xs text-muted-foreground">
                          {user.email}
                        </span>
                        <span className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                          {workspace.slug} · {workspace.plan} · {workspace.role}
                        </span>
                      </div>
                    </DropdownMenuLabel>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem render={<Link href="/settings" />}>
                    <Settings className="size-4" />
                    <span>Workspace settings</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => void signOut()}
                  >
                    <LogOut className="size-4" />
                    <span>Sign out</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create workspace</DialogTitle>
            <DialogDescription>
              Provision a new team workspace isolated by PostgreSQL RLS.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => void onCreateWorkspace(e)}>
            <div className="space-y-1.5">
              <Label htmlFor="ws-name">Workspace name</Label>
              <Input
                id="ws-name"
                value={newName}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                maxLength={120}
                placeholder="Acme Engineering"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ws-slug">Slug</Label>
              <Input
                id="ws-slug"
                value={newSlug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setNewSlug(e.target.value.toLowerCase());
                }}
                required
                pattern="[a-z0-9][a-z0-9-]{0,63}"
                placeholder="acme-engineering"
                className="font-mono"
              />
              <p className="text-xs text-muted-foreground">
                Lowercase letters, numbers, and hyphens (max 64 chars).
              </p>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={creating}>
                {creating ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Creating…
                  </>
                ) : (
                  "Create workspace"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
