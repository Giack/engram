"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ExternalLink,
  FolderKanban,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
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

interface Project {
  id: string;
  slug: string;
  name: string;
  repo_url: string | null;
  default_tags: string[];
  archived_at: string | null;
  created_at: string;
}

function repoHref(repoUrl: string): string {
  if (/^https?:\/\//i.test(repoUrl)) return repoUrl;
  return `https://${repoUrl}`;
}

export default function ProjectsPage(): React.ReactElement {
  const [projects, setProjects] = useState<Project[]>([]);
  const [role, setRole] = useState<"owner" | "admin" | "member">("member");
  const [loading, setLoading] = useState(true);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [saving, setSaving] = useState(false);

  const [archiveTarget, setArchiveTarget] = useState<Project | null>(null);
  const [archiving, setArchiving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `/api/projects?include_archived=${includeArchived ? "true" : "false"}`,
      );
      const data = (await res.json()) as {
        projects?: Project[];
        role?: "owner" | "admin" | "member";
        error?: { message: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? "Failed to load projects";
        setError(msg);
        toast.error(msg);
        return;
      }
      setProjects(data.projects ?? []);
      if (data.role) setRole(data.role);
      setError(null);
    } catch {
      const msg = "Network error while loading projects";
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [includeArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.slug.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        (p.repo_url?.toLowerCase().includes(q) ?? false) ||
        p.default_tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [projects, search]);

  const previewTags = useMemo(
    () =>
      Array.from(
        new Set(
          tagsRaw
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ),
    [tagsRaw],
  );

  function openCreate(): void {
    setEditing(null);
    setSlug("");
    setName("");
    setRepoUrl("");
    setTagsRaw("");
    setDialogOpen(true);
  }

  function openEdit(project: Project): void {
    setEditing(project);
    setSlug(project.slug);
    setName(project.name);
    setRepoUrl(project.repo_url ?? "");
    setTagsRaw(project.default_tags.join(", "));
    setDialogOpen(true);
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: slug.trim(),
          name: name.trim(),
          repo_url: repoUrl.trim() || null,
          default_tags: previewTags,
        }),
      });
      const data = (await res.json()) as {
        created?: boolean;
        error?: { message: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? "Save failed";
        toast.error(msg);
        return;
      }
      toast.success(
        editing
          ? `Project "${slug}" updated`
          : data.created
            ? `Project "${slug}" created`
            : `Project "${slug}" updated`,
      );
      setDialogOpen(false);
      await load();
    } catch {
      toast.error("Network error while saving project");
    } finally {
      setSaving(false);
    }
  }

  async function setArchived(project: Project, archived: boolean): Promise<void> {
    setArchiving(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(project.slug)}/archive`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ archived }),
        },
      );
      if (!res.ok) {
        const data = (await res.json()) as { error?: { message: string } };
        toast.error(data.error?.message ?? "Archive update failed");
        return;
      }
      toast.success(
        archived
          ? `Project "${project.slug}" archived`
          : `Project "${project.slug}" restored`,
      );
      setArchiveTarget(null);
      await load();
    } catch {
      toast.error("Network error while updating project status");
    } finally {
      setArchiving(false);
    }
  }

  const canArchive = role === "owner" || role === "admin";

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="text-sm text-muted-foreground">
            {canArchive
              ? "Create, edit, and soft-archive workspace projects."
              : "Create and edit workspace projects. Only owners and admins can archive or restore projects."}
          </p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="size-4" />
          New project
        </Button>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by slug, name, repo, tag…"
            className="pl-8"
          />
        </div>
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <Switch
              id="include-archived"
              checked={includeArchived}
              onCheckedChange={setIncludeArchived}
            />
            <Label
              htmlFor="include-archived"
              className="cursor-pointer text-sm font-normal text-muted-foreground"
            >
              Include archived
            </Label>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
            Refresh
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
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <FolderKanban className="mb-2 size-7 text-muted-foreground" />
              <p className="text-sm font-medium">
                {projects.length === 0
                  ? "No projects yet"
                  : "No matching projects"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {projects.length === 0
                  ? "Create your first project to organize scoped memories."
                  : "Try adjusting your filter or enabling archived projects."}
              </p>
              {projects.length === 0 ? (
                <Button className="mt-4" size="sm" onClick={openCreate}>
                  <Plus className="size-3.5" />
                  Create project
                </Button>
              ) : null}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Slug</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Repository</TableHead>
                  <TableHead>Default tags</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <span className="font-mono text-xs font-medium">
                          {p.slug}
                        </span>
                        <CopyButton
                          value={p.slug}
                          toastMessage={`Copied "${p.slug}"`}
                        />
                      </div>
                    </TableCell>
                    <TableCell className="font-medium">{p.name}</TableCell>
                    <TableCell>
                      {p.repo_url ? (
                        <a
                          href={repoHref(p.repo_url)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                        >
                          <span className="max-w-[200px] truncate">
                            {p.repo_url}
                          </span>
                          <ExternalLink className="size-3 shrink-0" />
                        </a>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {p.default_tags.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {p.default_tags.map((tag) => (
                            <Badge
                              key={tag}
                              variant="secondary"
                              className="font-mono text-[11px]"
                            >
                              {tag}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {p.archived_at ? (
                        <Badge
                          variant="outline"
                          className="border-amber-500/30 text-amber-600 dark:text-amber-400"
                        >
                          archived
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
                    <TableCell>
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => openEdit(p)}
                          aria-label={`Edit ${p.slug}`}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        {canArchive ? (
                          p.archived_at ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void setArchived(p, false)}
                              disabled={archiving}
                            >
                              <ArchiveRestore className="size-3.5" />
                              Restore
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              onClick={() => setArchiveTarget(p)}
                            >
                              <Archive className="size-3.5" />
                              Archive
                            </Button>
                          )
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editing ? `Edit project` : "New project"}
            </DialogTitle>
            <DialogDescription>
              {editing
                ? `Update metadata for "${editing.slug}".`
                : "Create a new workspace project or upsert an existing slug."}
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => void onSubmit(e)}>
            <div className="space-y-1.5">
              <Label htmlFor="project-slug">Slug</Label>
              <Input
                id="project-slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                required
                disabled={Boolean(editing)}
                pattern="[a-z0-9][a-z0-9-]{0,63}"
                placeholder="my-service"
                className="font-mono"
              />
              <p className="text-xs text-muted-foreground">
                Lowercase letters, numbers, and hyphens (max 64 chars).
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="project-name">Name</Label>
              <Input
                id="project-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={120}
                placeholder="My Service"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="project-repo">Repository URL</Label>
              <Input
                id="project-repo"
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                placeholder="https://github.com/org/repo"
                className="font-mono text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="project-tags">Default tags</Label>
              <Input
                id="project-tags"
                value={tagsRaw}
                onChange={(e) => setTagsRaw(e.target.value)}
                placeholder="core, mcp, ops"
              />
              {previewTags.length > 0 ? (
                <div className="flex flex-wrap gap-1 pt-1">
                  {previewTags.map((t) => (
                    <Badge
                      key={t}
                      variant="secondary"
                      className="font-mono text-[11px]"
                    >
                      {t}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Saving…
                  </>
                ) : editing ? (
                  "Save changes"
                ) : (
                  "Create project"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(archiveTarget)}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Archive &ldquo;{archiveTarget?.slug}&rdquo;?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This soft-archives the project by setting{" "}
              <code className="font-mono text-xs">archived_at</code>. You can
              restore it at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={archiving}
              onClick={() => {
                if (archiveTarget) void setArchived(archiveTarget, true);
              }}
            >
              {archiving ? "Archiving…" : "Archive project"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
