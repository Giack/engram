"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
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
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface ApiKey {
  id: string;
  user_id: string;
  owner_email: string | null;
  name: string;
  key_prefix: string;
  permissions: string[];
  allowed_project_ids: string[] | null;
  allow_user_lessons_read: boolean;
  allow_user_lessons_write: boolean;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

interface ProjectOption {
  id: string;
  slug: string;
  name: string;
}

export default function ApiKeysPage(): React.ReactElement {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [role, setRole] = useState<"owner" | "admin" | "member">("member");
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [mintOpen, setMintOpen] = useState(false);
  const [minting, setMinting] = useState(false);
  const [name, setName] = useState("");
  const [allowWrite, setAllowWrite] = useState(true);
  const [allowUserRead, setAllowUserRead] = useState(true);
  const [allowUserWrite, setAllowUserWrite] = useState(false);
  const [allProjects, setAllProjects] = useState(true);
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);

  const [secret, setSecret] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [keysRes, projRes] = await Promise.all([
        fetch("/api/api-keys"),
        fetch("/api/projects?include_archived=false"),
      ]);
      const data = (await keysRes.json()) as {
        api_keys?: ApiKey[];
        role?: "owner" | "admin" | "member";
        current_user_id?: string;
        error?: { message: string };
      };
      if (!keysRes.ok) {
        const msg = data.error?.message ?? "Failed to load API keys";
        setError(msg);
        toast.error(msg);
        return;
      }
      setKeys(data.api_keys ?? []);
      if (data.role) setRole(data.role);
      if (data.current_user_id) setCurrentUserId(data.current_user_id);
      setError(null);
      if (projRes.ok) {
        const pData = (await projRes.json()) as { projects?: ProjectOption[] };
        setProjects(pData.projects ?? []);
      }
    } catch {
      const msg = "Network error while loading API keys";
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openMint(): void {
    setName("");
    setAllowWrite(true);
    setAllowUserRead(true);
    setAllowUserWrite(false);
    setAllProjects(true);
    setSelectedProjectIds([]);
    setMintOpen(true);
  }

  function toggleProjectId(id: string, checked: boolean): void {
    setSelectedProjectIds((prev) =>
      checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id),
    );
  }

  async function onMint(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!allProjects && selectedProjectIds.length === 0) {
      toast.error("Select at least one project or allow all projects");
      return;
    }
    setMinting(true);
    try {
      const permissions = allowWrite ? ["read", "write"] : ["read"];
      const res = await fetch("/api/api-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          permissions,
          allow_user_lessons_read: allowUserRead,
          allow_user_lessons_write: allowWrite ? allowUserWrite : false,
          allowed_project_ids: allProjects ? null : selectedProjectIds,
        }),
      });
      const data = (await res.json()) as {
        secret?: string;
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Mint failed");
        return;
      }
      setMintOpen(false);
      setSecret(data.secret ?? null);
      toast.success("API key minted");
      await load();
    } catch {
      toast.error("Network error while minting API key");
    } finally {
      setMinting(false);
    }
  }

  async function revoke(key: ApiKey): Promise<void> {
    setRevoking(true);
    try {
      const res = await fetch(`/api/api-keys/${key.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json()) as { error?: { message: string } };
        toast.error(data.error?.message ?? "Revoke failed");
        return;
      }
      toast.success(`API key "${key.name}" revoked`);
      setRevokeTarget(null);
      await load();
    } catch {
      toast.error("Network error while revoking API key");
    } finally {
      setRevoking(false);
    }
  }

  const isAdmin = role === "owner" || role === "admin";

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">API keys</h1>
          <p className="text-sm text-muted-foreground">
            Mint scoped <code className="font-mono text-xs">sk_…</code> secrets
            (shown once). Stored as SHA-256 hashes only.{" "}
            {isAdmin
              ? "Showing all workspace keys."
              : "Showing your API keys for this workspace."}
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
          <Button onClick={openMint}>
            <Plus className="size-4" />
            Mint API key
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card className="py-0">
        <CardContent className="p-0">
          {loading ? (
            <div className="space-y-3 p-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : keys.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <KeyRound className="mb-2 size-7 text-muted-foreground" />
              <p className="text-sm font-medium">No API keys yet</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Mint an API key for headless MCP agents or scripts.
              </p>
              <Button className="mt-4" size="sm" onClick={openMint}>
                <Plus className="size-3.5" />
                Mint API key
              </Button>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  {isAdmin ? <TableHead>Owner</TableHead> : null}
                  <TableHead>Prefix</TableHead>
                  <TableHead>Permissions</TableHead>
                  <TableHead>Scope</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.map((k) => {
                  const isOwn =
                    currentUserId !== null && k.user_id === currentUserId;
                  const canRevoke = !k.revoked_at && (isAdmin || isOwn);
                  return (
                    <TableRow key={k.id}>
                      <TableCell className="font-medium">{k.name}</TableCell>
                      {isAdmin ? (
                        <TableCell className="text-xs text-muted-foreground">
                          <div className="flex items-center gap-1.5">
                            <span className="max-w-[180px] truncate">
                              {k.owner_email ?? "—"}
                            </span>
                            {isOwn ? (
                              <Badge variant="secondary" className="text-[10px]">
                                you
                              </Badge>
                            ) : null}
                          </div>
                        </TableCell>
                      ) : null}
                      <TableCell>
                        <code className="font-mono text-xs text-muted-foreground">
                          {k.key_prefix}…
                        </code>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {k.permissions.map((perm) => (
                            <Badge
                              key={perm}
                              variant="secondary"
                              className="font-mono text-[11px]"
                            >
                              {perm}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-1 text-xs">
                          <span className="text-foreground">
                            {k.allowed_project_ids === null
                              ? "All projects"
                              : `${k.allowed_project_ids.length} project${k.allowed_project_ids.length === 1 ? "" : "s"}`}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            user lessons:{" "}
                            {k.allow_user_lessons_read
                              ? k.allow_user_lessons_write
                                ? "rw"
                                : "r"
                              : k.allow_user_lessons_write
                                ? "w"
                                : "off"}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                        {k.last_used_at
                          ? new Date(k.last_used_at).toLocaleString()
                          : "Never"}
                      </TableCell>
                      <TableCell>
                        {k.revoked_at ? (
                          <Badge
                            variant="outline"
                            className="border-amber-500/30 text-amber-600 dark:text-amber-400"
                          >
                            revoked
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                          >
                            active
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {canRevoke ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => setRevokeTarget(k)}
                          >
                            <Trash2 className="size-3.5" />
                            Revoke
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Mint API key dialog */}
      <Dialog open={mintOpen} onOpenChange={setMintOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Mint API key</DialogTitle>
            <DialogDescription>
              Configure permissions and optional project scoping.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => void onMint(e)}>
            <div className="space-y-1.5">
              <Label htmlFor="key-name">Key name</Label>
              <Input
                id="key-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={120}
                placeholder="Claude Code — MacBook"
              />
            </div>

            <Separator />

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="perm-write" className="cursor-pointer">
                    Write access
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Allow creating, updating, and archiving memories.
                  </p>
                </div>
                <Switch
                  id="perm-write"
                  checked={allowWrite}
                  onCheckedChange={setAllowWrite}
                />
              </div>

              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="user-read" className="cursor-pointer">
                    Read personal lessons
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Include <code className="font-mono text-[11px]">scope=user</code>{" "}
                    memories in briefs and search.
                  </p>
                </div>
                <Switch
                  id="user-read"
                  checked={allowUserRead}
                  onCheckedChange={setAllowUserRead}
                />
              </div>

              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="user-write" className="cursor-pointer">
                    Write personal lessons
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Allow saving cross-workspace preferences.
                  </p>
                </div>
                <Switch
                  id="user-write"
                  checked={allowWrite && allowUserWrite}
                  disabled={!allowWrite}
                  onCheckedChange={setAllowUserWrite}
                />
              </div>
            </div>

            <Separator />

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="all-projects" className="cursor-pointer">
                    All workspace projects
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Disable to restrict this key to specific projects.
                  </p>
                </div>
                <Switch
                  id="all-projects"
                  checked={allProjects}
                  onCheckedChange={setAllProjects}
                />
              </div>

              {!allProjects ? (
                <div className="max-h-40 space-y-2 overflow-y-auto rounded-lg border bg-muted/30 p-3">
                  {projects.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No active projects available.
                    </p>
                  ) : (
                    projects.map((p) => (
                      <label
                        key={p.id}
                        className="flex cursor-pointer items-center gap-2 text-sm"
                      >
                        <Checkbox
                          checked={selectedProjectIds.includes(p.id)}
                          onCheckedChange={(checked) =>
                            toggleProjectId(p.id, Boolean(checked))
                          }
                        />
                        <span className="font-mono text-xs">{p.slug}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {p.name}
                        </span>
                      </label>
                    ))
                  )}
                </div>
              ) : null}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setMintOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={minting}>
                {minting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Minting…
                  </>
                ) : (
                  "Mint key"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* One-time secret reveal dialog */}
      <Dialog
        open={Boolean(secret)}
        onOpenChange={(open) => {
          if (!open) setSecret(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Save your new API key</DialogTitle>
            <DialogDescription>
              This secret is shown only once and cannot be recovered later.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Alert>
              <ShieldAlert className="size-4" />
              <AlertTitle>Copy it now</AlertTitle>
              <AlertDescription>
                Engram stores only the SHA-256 hash of this key.
              </AlertDescription>
            </Alert>
            {secret ? (
              <div className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-muted/60 p-3">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                  {secret}
                </code>
                <CopyButton
                  value={secret}
                  label="Copy"
                  variant="secondary"
                  toastMessage="API key copied"
                />
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button onClick={() => setSecret(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirm dialog */}
      <AlertDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Revoke &ldquo;{revokeTarget?.name}&rdquo;?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Any client authenticating with{" "}
              <code className="font-mono text-xs">
                {revokeTarget?.key_prefix}…
              </code>{" "}
              will immediately lose access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revoking}
              onClick={() => {
                if (revokeTarget) void revoke(revokeTarget);
              }}
            >
              {revoking ? "Revoking…" : "Revoke key"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
