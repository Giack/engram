"use client";

import { useRouter } from "next/navigation";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Loader2,
  LogOut,
  Mail,
  RefreshCw,
  Send,
  Trash2,
  UserPlus,
  Users,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { authClient } from "@/lib/auth-client";

type Role = "owner" | "admin" | "member";

interface MemberRow {
  id: string;
  userId: string;
  role: string;
  createdAt: string | Date;
  user?: {
    id: string;
    name?: string | null;
    email: string;
  };
}

interface InvitationRow {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string | Date;
}

interface WorkspaceInfo {
  id: string;
  name: string;
  slug: string;
}

function normalizeRole(raw: string | null | undefined): Role {
  if (!raw) return "member";
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.includes("owner")) return "owner";
  if (parts.includes("admin")) return "admin";
  return "member";
}

function roleBadgeClass(role: Role): string {
  if (role === "owner") {
    return "border-amber-500/30 text-amber-600 dark:text-amber-400";
  }
  if (role === "admin") {
    return "border-sky-500/30 text-sky-600 dark:text-sky-400";
  }
  return "text-muted-foreground";
}

export default function MembersPage(): React.ReactElement {
  const router = useRouter();
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [myRole, setMyRole] = useState<Role>("member");
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invitations, setInvitations] = useState<InvitationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Role>("member");
  const [inviting, setInviting] = useState(false);
  const [lastInviteLink, setLastInviteLink] = useState<{
    email: string;
    url: string;
  } | null>(null);

  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<MemberRow | null>(null);
  const [removing, setRemoving] = useState(false);

  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const [resendingId, setResendingId] = useState<string | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [wsRes, orgRes, sessionRes] = await Promise.all([
        fetch("/api/workspace"),
        authClient.organization.getFullOrganization(),
        authClient.getSession(),
      ]);

      const wsData = (await wsRes.json()) as {
        workspace?: WorkspaceInfo;
        role?: Role;
        error?: { message: string };
      };
      if (!wsRes.ok) {
        const msg = wsData.error?.message ?? "Failed to load workspace";
        setError(msg);
        toast.error(msg);
        return;
      }

      if (orgRes.error) {
        const msg = orgRes.error.message || "Failed to load members";
        setError(msg);
        toast.error(msg);
        return;
      }

      setWorkspace(wsData.workspace ?? null);
      setMyRole(normalizeRole(wsData.role));
      setMyUserId(sessionRes.data?.user?.id ?? null);

      const fullOrg = orgRes.data as {
        members?: MemberRow[];
        invitations?: InvitationRow[];
      } | null;
      setMembers(fullOrg?.members ?? []);
      setInvitations(
        (fullOrg?.invitations ?? []).filter((inv) => inv.status === "pending"),
      );
      setError(null);
    } catch {
      const msg = "Network error while loading members";
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const isAdmin = myRole === "owner" || myRole === "admin";
  const ownerCount = useMemo(
    () => members.filter((m) => normalizeRole(m.role) === "owner").length,
    [members],
  );

  function inviteUrlFor(id: string): string {
    if (typeof window === "undefined") return `/accept-invitation/${id}`;
    return `${window.location.origin}/accept-invitation/${id}`;
  }

  function openInviteDialog(): void {
    setInviteEmail("");
    setInviteRole("member");
    setInviteOpen(true);
  }

  async function onInvite(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;

    setInviting(true);
    try {
      const { data, error: invErr } =
        await authClient.organization.inviteMember({
          email,
          role: inviteRole,
        });
      if (invErr) {
        toast.error(invErr.message || "Failed to create invitation");
        return;
      }
      const id = (data as { id?: string } | null)?.id;
      if (id) {
        setLastInviteLink({ email, url: inviteUrlFor(id) });
      }
      toast.success(`Invitation created for ${email}`);
      setInviteOpen(false);
      await load();
    } catch {
      toast.error("Network error while sending invitation");
    } finally {
      setInviting(false);
    }
  }

  async function onChangeRole(member: MemberRow, nextRole: Role): Promise<void> {
    const currentRole = normalizeRole(member.role);
    if (currentRole === nextRole) return;
    setUpdatingMemberId(member.id);
    try {
      const { error: roleErr } = await authClient.organization.updateMemberRole(
        {
          memberId: member.id,
          role: nextRole,
        },
      );
      if (roleErr) {
        toast.error(roleErr.message || "Failed to update role");
        return;
      }
      toast.success("Member role updated");
      await load();
      router.refresh();
    } catch {
      toast.error("Network error while updating role");
    } finally {
      setUpdatingMemberId(null);
    }
  }

  async function onRemoveMember(member: MemberRow): Promise<void> {
    setRemoving(true);
    try {
      const { error: remErr } = await authClient.organization.removeMember({
        memberIdOrEmail: member.id,
      });
      if (remErr) {
        toast.error(remErr.message || "Failed to remove member");
        return;
      }
      toast.success("Member removed and workspace API keys revoked");
      setRemoveTarget(null);
      await load();
    } catch {
      toast.error("Network error while removing member");
    } finally {
      setRemoving(false);
    }
  }

  async function onLeaveWorkspace(): Promise<void> {
    setLeaving(true);
    try {
      const res = await fetch("/api/workspace/leave", { method: "POST" });
      const data = (await res.json()) as {
        next_organization_id?: string | null;
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to leave workspace");
        return;
      }
      toast.success("You left the workspace");
      setLeaveOpen(false);
      router.push("/dashboard");
      router.refresh();
    } catch {
      toast.error("Network error while leaving workspace");
    } finally {
      setLeaving(false);
    }
  }

  async function onResendInvite(inv: InvitationRow): Promise<void> {
    setResendingId(inv.id);
    try {
      const { data, error: resErr } =
        await authClient.organization.inviteMember({
          email: inv.email,
          role: normalizeRole(inv.role),
          resend: true,
        });
      if (resErr) {
        toast.error(resErr.message || "Failed to resend invitation");
        return;
      }
      const id = (data as { id?: string } | null)?.id ?? inv.id;
      setLastInviteLink({ email: inv.email, url: inviteUrlFor(id) });
      toast.success(`Invitation refreshed for ${inv.email}`);
      await load();
    } catch {
      toast.error("Network error while resending invitation");
    } finally {
      setResendingId(null);
    }
  }

  async function onCancelInvite(inv: InvitationRow): Promise<void> {
    setCancelingId(inv.id);
    try {
      const { error: canErr } = await authClient.organization.cancelInvitation({
        invitationId: inv.id,
      });
      if (canErr) {
        toast.error(canErr.message || "Failed to cancel invitation");
        return;
      }
      toast.success(`Invitation for ${inv.email} canceled`);
      await load();
    } catch {
      toast.error("Network error while canceling invitation");
    } finally {
      setCancelingId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Members</h1>
            <Badge variant="outline" className={roleBadgeClass(myRole)}>
              {myRole}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {workspace
              ? `Manage teammates and roles for ${workspace.name}.`
              : "Manage teammates and roles for this workspace."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw
              className={loading ? "size-3.5 animate-spin" : "size-3.5"}
            />
            Refresh
          </Button>
          {isAdmin ? (
            <Button onClick={openInviteDialog}>
              <UserPlus className="size-4" />
              Invite member
            </Button>
          ) : null}
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {lastInviteLink ? (
        <Alert>
          <Mail className="size-4" />
          <AlertTitle>Share invitation link</AlertTitle>
          <AlertDescription className="mt-1 space-y-2">
            <p className="text-xs text-muted-foreground">
              Send this link to <strong>{lastInviteLink.email}</strong> to join
              the workspace (useful when SMTP email delivery is not configured).
            </p>
            <div className="flex items-center gap-2 rounded-lg border bg-muted/50 p-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                {lastInviteLink.url}
              </code>
              <CopyButton
                value={lastInviteLink.url}
                label="Copy link"
                variant="secondary"
                toastMessage="Invitation link copied"
              />
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      <Card className="py-0">
        <CardHeader className="py-4">
          <CardTitle className="text-base">Workspace members</CardTitle>
          <CardDescription>
            Shared <code className="font-mono text-xs">project</code> and{" "}
            <code className="font-mono text-xs">workspace</code> memories are
            visible to all members. Personal{" "}
            <code className="font-mono text-xs">scope=user</code> lessons remain
            private.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="space-y-3 p-4">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : members.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Users className="mb-2 size-7 text-muted-foreground" />
              <p className="text-sm font-medium">No members found</p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Joined</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {members.map((m) => {
                  const role = normalizeRole(m.role);
                  const isSelf = myUserId !== null && m.userId === myUserId;
                  const isSoleOwner = role === "owner" && ownerCount <= 1;

                  const canEditRole =
                    (myRole === "owner" && !isSoleOwner) ||
                    (myRole === "admin" && role !== "owner");

                  const canRemove =
                    !isSelf &&
                    ((myRole === "owner" && !isSoleOwner) ||
                      (myRole === "admin" && role !== "owner"));

                  const assignableRoles: Role[] =
                    myRole === "owner"
                      ? ["owner", "admin", "member"]
                      : ["admin", "member"];

                  return (
                    <TableRow key={m.id}>
                      <TableCell>
                        <div className="flex flex-col">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium">
                              {m.user?.name || m.user?.email || m.userId}
                            </span>
                            {isSelf ? (
                              <Badge variant="secondary" className="text-[10px]">
                                you
                              </Badge>
                            ) : null}
                          </div>
                          {m.user?.email ? (
                            <span className="text-xs text-muted-foreground">
                              {m.user.email}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        {canEditRole ? (
                          <Select
                            value={role}
                            disabled={updatingMemberId === m.id}
                            onValueChange={(val) => {
                              if (!val) return;
                              void onChangeRole(m, val as Role);
                            }}
                          >
                            <SelectTrigger size="sm" className="w-28">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {assignableRoles.map((r) => (
                                <SelectItem key={r} value={r}>
                                  {r}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Badge variant="outline" className={roleBadgeClass(role)}>
                            {role}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                        {new Date(m.createdAt).toLocaleDateString()}
                      </TableCell>
                      <TableCell className="text-right">
                        {isSelf ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isSoleOwner || leaving}
                            title={
                              isSoleOwner
                                ? "Promote another owner before leaving"
                                : "Leave workspace"
                            }
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => setLeaveOpen(true)}
                          >
                            <LogOut className="size-3.5" />
                            Leave
                          </Button>
                        ) : canRemove ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => setRemoveTarget(m)}
                          >
                            <Trash2 className="size-3.5" />
                            Remove
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {isAdmin ? (
        <Card className="py-0">
          <CardHeader className="py-4">
            <CardTitle className="text-base">Pending invitations</CardTitle>
            <CardDescription>
              Copy an invite link to share directly, resend to extend
              expiration, or cancel pending invites.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {loading ? (
              <div className="space-y-3 p-4">
                <Skeleton className="h-10 w-full" />
              </div>
            ) : invitations.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-10 text-center">
                <Mail className="mb-2 size-6 text-muted-foreground" />
                <p className="text-sm font-medium">No pending invitations</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Invite a teammate to share this workspace.
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Email</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Expires</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invitations.map((inv) => {
                    const role = normalizeRole(inv.role);
                    return (
                      <TableRow key={inv.id}>
                        <TableCell className="font-medium">
                          {inv.email}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant="outline"
                            className={roleBadgeClass(role)}
                          >
                            {role}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                          {new Date(inv.expiresAt).toLocaleString()}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center justify-end gap-1">
                            <CopyButton
                              value={inviteUrlFor(inv.id)}
                              label="Copy link"
                              variant="outline"
                              toastMessage="Invitation link copied"
                            />
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={resendingId === inv.id}
                              onClick={() => void onResendInvite(inv)}
                            >
                              <Send className="size-3.5" />
                              Resend
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={cancelingId === inv.id}
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              onClick={() => void onCancelInvite(inv)}
                            >
                              <XCircle className="size-3.5" />
                              Cancel
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      ) : null}

      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Invite member</DialogTitle>
            <DialogDescription>
              Invite a teammate by email. You will receive a shareable link to
              send immediately.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => void onInvite(e)}>
            <div className="space-y-1.5">
              <Label htmlFor="invite-email">Email</Label>
              <Input
                id="invite-email"
                type="email"
                required
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="teammate@company.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invite-role">Role</Label>
              <Select
                value={inviteRole}
                onValueChange={(val) => {
                  if (!val) return;
                  setInviteRole(val as Role);
                }}
              >
                <SelectTrigger id="invite-role" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">
                    member — read/write memories & own API keys
                  </SelectItem>
                  <SelectItem value="admin">
                    admin — manage members, settings & all API keys
                  </SelectItem>
                  {myRole === "owner" ? (
                    <SelectItem value="owner">
                      owner — full workspace control
                    </SelectItem>
                  ) : null}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setInviteOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={inviting}>
                {inviting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Inviting…
                  </>
                ) : (
                  "Send invitation"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(removeTarget)}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove{" "}
              {removeTarget?.user?.name ||
                removeTarget?.user?.email ||
                "member"}
              ?
            </AlertDialogTitle>
            <AlertDialogDescription>
              They will lose access to this workspace and all of their active
              API keys for this workspace will be revoked immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removing}
              onClick={() => {
                if (removeTarget) void onRemoveMember(removeTarget);
              }}
            >
              {removing ? "Removing…" : "Remove member"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave {workspace?.name ?? "workspace"}?</AlertDialogTitle>
            <AlertDialogDescription>
              You will lose access to this workspace and your active API keys
              scoped to it will be revoked immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={leaving}
              onClick={() => void onLeaveWorkspace()}
            >
              {leaving ? "Leaving…" : "Leave workspace"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
