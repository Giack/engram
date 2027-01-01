"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Brain,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Eye,
  History,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  X,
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
import { Card, CardContent, CardFooter } from "@/components/ui/card";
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
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

type MemoryType =
  | "fact"
  | "decision"
  | "preference"
  | "incident"
  | "handoff"
  | "note";

type MemoryOrigin = "agent" | "user_stated" | "external_unverified";

interface MemoryRow {
  id: string;
  scope: "project" | "workspace" | "user";
  title: string;
  content: string;
  tags: string[];
  logical_key: string | null;
  pinned: boolean;
  memory_type: MemoryType | null;
  origin: MemoryOrigin;
  expires_at: string | null;
  status: string;
  project_slug: string | null;
  has_embedding: boolean;
  code_refs?: Array<{
    path: string;
    repo?: string;
    symbol?: string;
    git_sha?: string;
  }>;
  verified_at?: string | null;
  stale_reason?: string | null;
  stale_detected_at?: string | null;
  updated_at: string;
}

const MEMORY_TYPES: MemoryType[] = [
  "fact",
  "decision",
  "preference",
  "incident",
  "handoff",
  "note",
];

const MEMORY_ORIGINS: MemoryOrigin[] = [
  "agent",
  "user_stated",
  "external_unverified",
];

function originBadgeLabel(origin: MemoryOrigin): string {
  switch (origin) {
    case "agent":
      return "agent";
    case "user_stated":
      return "user";
    case "external_unverified":
      return "untrusted";
    default: {
      const _exhaustive: never = origin;
      return _exhaustive;
    }
  }
}

const TTL_OPTIONS: { value: string; label: string; seconds?: number }[] = [
  { value: "never", label: "Never expires" },
  { value: "24h", label: "24 hours", seconds: 86_400 },
  { value: "7d", label: "7 days", seconds: 604_800 },
  { value: "30d", label: "30 days", seconds: 2_592_000 },
];

const ALL_TYPES = "__all__";
const NO_TYPE = "__none__";

function formatExpiry(iso: string): { label: string; expired: boolean } {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return { label: "expired", expired: true };
  const hours = Math.ceil(diffMs / 3_600_000);
  if (hours < 24) return { label: `expires in ${hours}h`, expired: false };
  const days = Math.ceil(diffMs / 86_400_000);
  return { label: `expires in ${days}d`, expired: false };
}

function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ProjectOption {
  id: string;
  slug: string;
  name: string;
}

interface MemoryRevisionRow {
  id: string;
  memory_id: string;
  version: number;
  title: string;
  content: string;
  source_agent: string;
  created_at: string;
}

type DiffLine = { type: "same" | "add" | "del"; text: string };

/** Minimal line diff (LCS) for revision vs current comparison. */
function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => 0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? (dp[i + 1]![j + 1] ?? 0) + 1
          : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "same", text: a[i]! });
      i++;
      j++;
    } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
      out.push({ type: "del", text: a[i]! });
      i++;
    } else {
      out.push({ type: "add", text: b[j]! });
      j++;
    }
  }
  while (i < n) {
    out.push({ type: "del", text: a[i]! });
    i++;
  }
  while (j < m) {
    out.push({ type: "add", text: b[j]! });
    j++;
  }
  return out;
}

const PAGE_SIZE = 25;
const ALL_PROJECTS = "__all__";

function parseTags(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
}

export default function MemoriesPage(): React.ReactElement {
  const [memories, setMemories] = useState<MemoryRow[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState(ALL_PROJECTS);
  const [scopeFilter, setScopeFilter] = useState("project,workspace,user");
  const [statusFilter, setStatusFilter] = useState("active");
  const [typeFilter, setTypeFilter] = useState(ALL_TYPES);
  const [lifecycleFilter, setLifecycleFilter] = useState("default");
  const [archivingExpired, setArchivingExpired] = useState(false);
  const [tagsInput, setTagsInput] = useState("");
  const [tagsFilter, setTagsFilter] = useState("");
  const [offset, setOffset] = useState(0);

  // Detail & edit Sheet state
  const [selected, setSelected] = useState<MemoryRow | null>(null);
  const [sheetMode, setSheetMode] = useState<"view" | "edit" | "history">(
    "view",
  );
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editPinned, setEditPinned] = useState(false);
  const [editType, setEditType] = useState<string>(NO_TYPE);
  const [editOrigin, setEditOrigin] = useState<MemoryOrigin>("agent");
  const [editExpiresAt, setEditExpiresAt] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const [revisions, setRevisions] = useState<MemoryRevisionRow[]>([]);
  const [revisionsLoading, setRevisionsLoading] = useState(false);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(
    null,
  );
  const [restoringRevision, setRestoringRevision] = useState(false);

  // Archive confirm dialog
  const [archiveTarget, setArchiveTarget] = useState<MemoryRow | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [verifying, setVerifying] = useState(false);

  // Create Dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [createTab, setCreateTab] = useState<"lesson" | "context">("lesson");
  const [creating, setCreating] = useState(false);
  const [lessonScope, setLessonScope] = useState<"workspace" | "user">(
    "workspace",
  );
  const [lessonTitle, setLessonTitle] = useState("");
  const [lessonContent, setLessonContent] = useState("");
  const [lessonTags, setLessonTags] = useState("");
  const [lessonPinned, setLessonPinned] = useState(false);
  const [lessonType, setLessonType] = useState<string>(NO_TYPE);
  const [lessonOrigin, setLessonOrigin] = useState<MemoryOrigin>("agent");
  const [lessonTtl, setLessonTtl] = useState<string>("never");

  const [ctxProject, setCtxProject] = useState("");
  const [ctxKey, setCtxKey] = useState("");
  const [ctxTitle, setCtxTitle] = useState("");
  const [ctxContent, setCtxContent] = useState("");
  const [ctxTags, setCtxTags] = useState("");
  const [ctxType, setCtxType] = useState<string>(NO_TYPE);
  const [ctxOrigin, setCtxOrigin] = useState<MemoryOrigin>("agent");
  const [ctxTtl, setCtxTtl] = useState<string>("never");

  // Hydrate initial filters from URL query params (?q=...&lifecycle=drifted)
  // without useSearchParams() so Next.js renders cleanly without extra Suspense.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const q = sp.get("q")?.trim();
    if (q) {
      setQueryInput(q);
      setQuery(q);
    }
    const lc = sp.get("lifecycle");
    if (
      lc === "drifted" ||
      lc === "expiring" ||
      lc === "stale" ||
      lc === "expired"
    ) {
      setLifecycleFilter(lc);
    }
  }, []);

  // Debounce search and tags
  useEffect(() => {
    const id = window.setTimeout(() => {
      setQuery(queryInput.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(id);
  }, [queryInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setTagsFilter(parseTags(tagsInput).join(","));
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(id);
  }, [tagsInput]);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/projects?include_archived=false");
        const data = (await res.json()) as { projects?: ProjectOption[] };
        if (res.ok && data.projects) {
          setProjects(data.projects);
          setCtxProject((prev) => prev || data.projects?.[0]?.slug || "");
        }
      } catch {
        // Non-fatal: selector stays empty
      }
    })();
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (query) params.set("query", query);
      if (projectFilter !== ALL_PROJECTS) {
        params.set("project_slug", projectFilter);
      }
      if (scopeFilter) params.set("scopes", scopeFilter);
      if (statusFilter) params.set("status", statusFilter);
      if (typeFilter !== ALL_TYPES) params.set("memory_type", typeFilter);
      if (lifecycleFilter === "expiring") {
        params.set("expiring_within_days", "7");
      } else if (lifecycleFilter === "stale") {
        params.set("stale_days", "60");
      } else if (lifecycleFilter === "drifted") {
        params.set("only_stale", "true");
      } else if (lifecycleFilter === "expired") {
        params.set("include_expired", "true");
      }
      if (tagsFilter) params.set("tags", tagsFilter);
      params.set("limit", String(PAGE_SIZE));
      params.set("offset", String(offset));

      const res = await fetch(`/api/memories?${params.toString()}`);
      const data = (await res.json()) as {
        memories?: MemoryRow[];
        total?: number;
        error?: { message: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? "Failed to load memories";
        setError(msg);
        toast.error(msg);
        return;
      }
      setMemories(data.memories ?? []);
      setTotal(data.total ?? 0);
      setError(null);
    } catch {
      const msg = "Network error while loading memories";
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [
    query,
    projectFilter,
    scopeFilter,
    statusFilter,
    typeFilter,
    lifecycleFilter,
    tagsFilter,
    offset,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  function openMemory(memory: MemoryRow, mode: "view" | "edit" = "view"): void {
    setSelected(memory);
    setSheetMode(mode);
    setEditTitle(memory.title);
    setEditContent(memory.content);
    setEditTags(memory.tags.join(", "));
    setEditPinned(memory.pinned);
    setEditType(memory.memory_type ?? NO_TYPE);
    setEditOrigin(memory.origin ?? "agent");
    setEditExpiresAt(toDatetimeLocalValue(memory.expires_at));
    setRevisions([]);
    setSelectedRevisionId(null);
  }

  async function loadRevisions(memoryId: string): Promise<void> {
    setRevisionsLoading(true);
    try {
      const res = await fetch(`/api/memories/${memoryId}/revisions`);
      const data = (await res.json()) as {
        revisions?: MemoryRevisionRow[];
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to load revisions");
        setRevisions([]);
        return;
      }
      const list = data.revisions ?? [];
      setRevisions(list);
      setSelectedRevisionId(list[0]?.id ?? null);
    } catch {
      toast.error("Network error while loading revisions");
      setRevisions([]);
    } finally {
      setRevisionsLoading(false);
    }
  }

  async function openHistory(memory: MemoryRow): Promise<void> {
    openMemory(memory, "view");
    setSheetMode("history");
    await loadRevisions(memory.id);
  }

  /**
   * Restore a revision via upsertContext when the memory is keyed project
   * context (creates a new revision of the current body). Otherwise PATCH
   * title/content through the dashboard update path.
   */
  async function restoreRevision(revision: MemoryRevisionRow): Promise<void> {
    if (!selected) return;
    setRestoringRevision(true);
    try {
      if (selected.logical_key && selected.project_slug) {
        const res = await fetch("/api/memories", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "context",
            project_slug: selected.project_slug,
            key: selected.logical_key,
            title: revision.title,
            content: revision.content,
            tags: selected.tags,
            source_agent: "dashboard-restore",
            memory_type: selected.memory_type,
            expires_at: selected.expires_at,
          }),
        });
        const data = (await res.json()) as {
          memory?: Partial<MemoryRow>;
          error?: { message: string };
        };
        if (!res.ok) {
          toast.error(data.error?.message ?? "Failed to restore revision");
          return;
        }
        toast.success(`Restored version ${revision.version}`);
        setSelected((prev) =>
          prev
            ? {
                ...prev,
                title: data.memory?.title ?? revision.title,
                content: data.memory?.content ?? revision.content,
                updated_at: data.memory?.updated_at
                  ? String(data.memory.updated_at)
                  : prev.updated_at,
              }
            : prev,
        );
      } else {
        const res = await fetch(`/api/memories/${selected.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: revision.title,
            content: revision.content,
          }),
        });
        const data = (await res.json()) as {
          memory?: Partial<MemoryRow>;
          error?: { message: string };
        };
        if (!res.ok) {
          toast.error(data.error?.message ?? "Failed to restore revision");
          return;
        }
        toast.success(`Restored version ${revision.version}`);
        setSelected((prev) =>
          prev
            ? {
                ...prev,
                title: data.memory?.title ?? revision.title,
                content: data.memory?.content ?? revision.content,
                updated_at: data.memory?.updated_at
                  ? String(data.memory.updated_at)
                  : prev.updated_at,
              }
            : prev,
        );
      }
      setEditTitle(revision.title);
      setEditContent(revision.content);
      await load();
      await loadRevisions(selected.id);
      setSheetMode("view");
    } catch {
      toast.error("Network error while restoring revision");
    } finally {
      setRestoringRevision(false);
    }
  }

  function resetFilters(): void {
    setQueryInput("");
    setQuery("");
    setProjectFilter(ALL_PROJECTS);
    setScopeFilter("project,workspace,user");
    setStatusFilter("active");
    setTypeFilter(ALL_TYPES);
    setLifecycleFilter("default");
    setTagsInput("");
    setTagsFilter("");
    setOffset(0);
  }

  async function onArchiveExpired(): Promise<void> {
    setArchivingExpired(true);
    try {
      const res = await fetch("/api/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "archive_expired" }),
      });
      const data = (await res.json()) as {
        archived_count?: number;
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to archive expired memories");
        return;
      }
      const count = data.archived_count ?? 0;
      toast.success(
        count > 0
          ? `Archived ${count} expired ${count === 1 ? "memory" : "memories"}`
          : "No expired memories to archive",
      );
      await load();
    } catch {
      toast.error("Network error while archiving expired memories");
    } finally {
      setArchivingExpired(false);
    }
  }

  async function onCreateLesson(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const tags = parseTags(lessonTags);
    if (tags.length === 0) {
      toast.error("Provide at least one tag");
      return;
    }
    setCreating(true);
    try {
      const ttlSeconds = TTL_OPTIONS.find((o) => o.value === lessonTtl)?.seconds;
      const res = await fetch("/api/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "lesson",
          scope: lessonScope,
          title: lessonTitle.trim(),
          content: lessonContent.trim(),
          tags,
          source_agent: "dashboard",
          origin: lessonOrigin,
          pinned: lessonPinned,
          ...(lessonType !== NO_TYPE ? { memory_type: lessonType } : {}),
          ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}),
        }),
      });
      const data = (await res.json()) as {
        redacted_secrets?: string[];
        similar_memories?: { id: string; title: string; similarity: number }[];
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to save lesson");
        return;
      }
      toast.success("Lesson saved");
      if (data.redacted_secrets && data.redacted_secrets.length > 0) {
        toast.info(
          `Saved with redacted secrets: ${data.redacted_secrets.join(", ")}`,
        );
      }
      if (data.similar_memories && data.similar_memories.length > 0) {
        toast.info(
          `Similar lesson found: "${data.similar_memories[0]!.title}"`,
        );
      }
      setLessonTitle("");
      setLessonContent("");
      setLessonTags("");
      setLessonPinned(false);
      setLessonType(NO_TYPE);
      setLessonOrigin("agent");
      setLessonTtl("never");
      setCreateOpen(false);
      setOffset(0);
      await load();
    } catch {
      toast.error("Network error while saving lesson");
    } finally {
      setCreating(false);
    }
  }

  async function onCreateContext(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!ctxProject) {
      toast.error("Select a project first");
      return;
    }
    setCreating(true);
    try {
      const ttlSeconds = TTL_OPTIONS.find((o) => o.value === ctxTtl)?.seconds;
      const res = await fetch("/api/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "context",
          project_slug: ctxProject,
          key: ctxKey.trim(),
          title: ctxTitle.trim(),
          content: ctxContent.trim(),
          tags: parseTags(ctxTags),
          source_agent: "dashboard",
          origin: ctxOrigin,
          ...(ctxType !== NO_TYPE ? { memory_type: ctxType } : {}),
          ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}),
        }),
      });
      const data = (await res.json()) as {
        redacted_secrets?: string[];
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to upsert context");
        return;
      }
      toast.success("Project context saved");
      if (data.redacted_secrets && data.redacted_secrets.length > 0) {
        toast.info(
          `Saved with redacted secrets: ${data.redacted_secrets.join(", ")}`,
        );
      }
      setCtxKey("");
      setCtxTitle("");
      setCtxContent("");
      setCtxTags("");
      setCtxType(NO_TYPE);
      setCtxOrigin("agent");
      setCtxTtl("never");
      setCreateOpen(false);
      setOffset(0);
      await load();
    } catch {
      toast.error("Network error while saving context");
    } finally {
      setCreating(false);
    }
  }

  async function onSaveEdit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!selected) return;
    setSavingEdit(true);
    try {
      const tags = parseTags(editTags);
      const nextMemoryType =
        editType === NO_TYPE ? null : (editType as MemoryType);
      const nextExpiresAt = editExpiresAt
        ? new Date(editExpiresAt).toISOString()
        : null;
      const res = await fetch(`/api/memories/${selected.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: editTitle.trim(),
          content: editContent,
          tags,
          pinned: editPinned,
          memory_type: nextMemoryType,
          origin: editOrigin,
          expires_at: nextExpiresAt,
        }),
      });
      const data = (await res.json()) as {
        memory?: Partial<MemoryRow>;
        redacted_secrets?: string[];
        error?: { message: string };
      };
      if (!res.ok) {
        toast.error(data.error?.message ?? "Failed to update memory");
        return;
      }
      toast.success("Memory updated");
      if (data.redacted_secrets && data.redacted_secrets.length > 0) {
        toast.info(
          `Saved with redacted secrets: ${data.redacted_secrets.join(", ")}`,
        );
      }
      setSelected((prev) =>
        prev
          ? {
              ...prev,
              title: data.memory?.title ?? editTitle.trim(),
              content: data.memory?.content ?? editContent,
              tags,
              pinned: editPinned,
              memory_type:
                data.memory?.memory_type !== undefined
                  ? (data.memory.memory_type as MemoryType | null)
                  : nextMemoryType,
              origin:
                data.memory?.origin !== undefined
                  ? (data.memory.origin as MemoryOrigin)
                  : editOrigin,
              expires_at:
                data.memory?.expires_at !== undefined
                  ? data.memory.expires_at
                    ? String(data.memory.expires_at)
                    : null
                  : nextExpiresAt,
              updated_at: data.memory?.updated_at
                ? String(data.memory.updated_at)
                : new Date().toISOString(),
              }
          : null,
      );
      setSheetMode("view");
      await load();
    } catch {
      toast.error("Network error while updating memory");
    } finally {
      setSavingEdit(false);
    }
  }

  async function togglePin(memory: MemoryRow): Promise<void> {
    try {
      const res = await fetch(`/api/memories/${memory.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pinned: !memory.pinned }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: { message: string } };
        toast.error(data.error?.message ?? "Pin update failed");
        return;
      }
      toast.success(memory.pinned ? "Memory unpinned" : "Memory pinned");
      if (selected?.id === memory.id) {
        setSelected({ ...selected, pinned: !memory.pinned });
        setEditPinned(!memory.pinned);
      }
      await load();
    } catch {
      toast.error("Network error while updating pin state");
    }
  }

  async function archive(memory: MemoryRow): Promise<void> {
    setArchiving(true);
    try {
      const res = await fetch(`/api/memories/${memory.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: { message: string } };
        toast.error(data.error?.message ?? "Archive failed");
        return;
      }
      toast.success("Memory archived");
      setArchiveTarget(null);
      if (selected?.id === memory.id) setSelected(null);
      await load();
    } catch {
      toast.error("Network error while archiving memory");
    } finally {
      setArchiving(false);
    }
  }

  const hasFilters =
    Boolean(queryInput) ||
    projectFilter !== ALL_PROJECTS ||
    scopeFilter !== "project,workspace,user" ||
    statusFilter !== "active" ||
    typeFilter !== ALL_TYPES ||
    lifecycleFilter !== "default" ||
    Boolean(tagsInput);

  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + memories.length, total);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Memories</h1>
            <Badge variant="secondary" className="tabular-nums">
              {total}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Browse, search, edit, pin, and archive project context and lessons.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="size-4" />
          New memory
        </Button>
      </div>

      <Card className="py-3">
        <CardContent className="space-y-3 px-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="Search memories (FTS)…"
                className="pr-8 pl-8"
              />
              {queryInput ? (
                <button
                  type="button"
                  onClick={() => setQueryInput("")}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
              <Select
                value={projectFilter}
                onValueChange={(v) => {
                  if (v !== null) {
                    setProjectFilter(v);
                    setOffset(0);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-44">
                  <SelectValue placeholder="All projects" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.slug}>
                      {p.slug}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select
                value={statusFilter}
                onValueChange={(v) => {
                  if (v !== null) {
                    setStatusFilter(v);
                    setOffset(0);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-36">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="archived">Archived</SelectItem>
                  <SelectItem value="superseded">Superseded</SelectItem>
                  <SelectItem value="all">All statuses</SelectItem>
                </SelectContent>
              </Select>

              <Select
                value={typeFilter}
                onValueChange={(v) => {
                  if (v !== null) {
                    setTypeFilter(v);
                    setOffset(0);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-36">
                  <SelectValue placeholder="All types" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_TYPES}>All types</SelectItem>
                  {MEMORY_TYPES.map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select
                value={lifecycleFilter}
                onValueChange={(v) => {
                  if (v !== null) {
                    setLifecycleFilter(v);
                    setOffset(0);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-40">
                  <SelectValue placeholder="Lifecycle" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Default (active TTL)</SelectItem>
                  <SelectItem value="drifted">Needs review (drift)</SelectItem>
                  <SelectItem value="expiring">Expiring (7d)</SelectItem>
                  <SelectItem value="stale">Stale (60d+)</SelectItem>
                  <SelectItem value="expired">Include expired</SelectItem>
                </SelectContent>
              </Select>

              <Input
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="tags (a,b)"
                className="col-span-2 w-full font-mono text-xs sm:w-36"
              />

              <Button
                variant="outline"
                size="icon-sm"
                onClick={() => void load()}
                disabled={loading}
                aria-label="Refresh memories"
              >
                <RefreshCw
                  className={loading ? "size-3.5 animate-spin" : "size-3.5"}
                />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Tabs
              value={scopeFilter}
              onValueChange={(v) => {
                setScopeFilter(String(v));
                setOffset(0);
              }}
            >
              <TabsList>
                <TabsTrigger value="project,workspace,user">All</TabsTrigger>
                <TabsTrigger value="project">Project</TabsTrigger>
                <TabsTrigger value="workspace">Workspace</TabsTrigger>
                <TabsTrigger value="user">User</TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex items-center gap-2">
              {lifecycleFilter === "expired" ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={archivingExpired}
                  onClick={() => void onArchiveExpired()}
                >
                  {archivingExpired ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Archive className="size-3.5" />
                  )}
                  Archive expired
                </Button>
              ) : null}
              {hasFilters ? (
                <Button variant="ghost" size="sm" onClick={resetFilters}>
                  Reset filters
                </Button>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Card>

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
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-11 w-full" />
              ))}
            </div>
          ) : memories.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <Brain className="mb-2 size-7 text-muted-foreground" />
              <p className="text-sm font-medium">No matching memories</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {hasFilters
                  ? "Adjust your filters or clear search terms."
                  : "Create a lesson or project context entry to get started."}
              </p>
              <Button
                className="mt-4"
                size="sm"
                variant={hasFilters ? "outline" : "default"}
                onClick={() =>
                  hasFilters ? resetFilters() : setCreateOpen(true)
                }
              >
                {hasFilters ? "Reset filters" : "New memory"}
              </Button>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Title</TableHead>
                  <TableHead>Scope</TableHead>
                  <TableHead>Key / tags</TableHead>
                  <TableHead>Index</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {memories.map((m) => (
                  <TableRow
                    key={m.id}
                    className="cursor-pointer"
                    onClick={() => openMemory(m, "view")}
                  >
                    <TableCell className="max-w-[280px]">
                      <div className="flex items-center gap-2">
                        {m.pinned ? (
                          <Pin className="size-3.5 shrink-0 text-amber-500" />
                        ) : null}
                        <span className="truncate font-medium text-foreground">
                          {m.title}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {m.status !== "active" ? (
                          <Badge
                            variant="outline"
                            className="mt-1 border-amber-500/30 text-[10px] text-amber-600 dark:text-amber-400"
                          >
                            {m.status}
                          </Badge>
                        ) : null}
                        {m.memory_type ? (
                          <Badge
                            variant="outline"
                            className="mt-1 font-mono text-[10px] text-muted-foreground"
                          >
                            {m.memory_type}
                          </Badge>
                        ) : null}
                        {m.origin && m.origin !== "agent" ? (
                          <Badge
                            variant="outline"
                            className={
                              m.origin === "external_unverified"
                                ? "mt-1 border-amber-500/30 text-[10px] text-amber-600 dark:text-amber-400"
                                : "mt-1 font-mono text-[10px] text-muted-foreground"
                            }
                          >
                            {originBadgeLabel(m.origin)}
                          </Badge>
                        ) : null}
                        {m.stale_detected_at ? (
                          <Badge
                            variant="outline"
                            className="mt-1 gap-1 border-amber-500/40 text-[10px] text-amber-700 dark:text-amber-400"
                          >
                            <AlertTriangle className="size-2.5" />
                            drift
                          </Badge>
                        ) : null}
                        {m.code_refs && m.code_refs.length > 0 ? (
                          <Badge
                            variant="outline"
                            className="mt-1 gap-1 font-mono text-[10px] text-muted-foreground"
                          >
                            <Code2 className="size-2.5" />
                            {m.code_refs.length} ref{m.code_refs.length > 1 ? "s" : ""}
                          </Badge>
                        ) : null}
                        {m.expires_at ? (() => {
                          const exp = formatExpiry(m.expires_at);
                          return (
                            <Badge
                              variant="outline"
                              className={
                                exp.expired
                                  ? "mt-1 gap-1 border-destructive/40 text-[10px] text-destructive"
                                  : "mt-1 gap-1 border-amber-500/30 text-[10px] text-amber-600 dark:text-amber-400"
                              }
                            >
                              <Clock className="size-2.5" />
                              {exp.label}
                            </Badge>
                          );
                        })() : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-1">
                        <Badge variant="secondary" className="w-fit text-[11px]">
                          {m.scope}
                        </Badge>
                        {m.project_slug ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {m.project_slug}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-[220px]">
                      {m.logical_key ? (
                        <div className="truncate font-mono text-xs text-foreground">
                          {m.logical_key}
                        </div>
                      ) : null}
                      {m.tags.length > 0 ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {m.tags.slice(0, 3).map((tag) => (
                            <Badge
                              key={tag}
                              variant="outline"
                              className="font-mono text-[10px]"
                            >
                              {tag}
                            </Badge>
                          ))}
                          {m.tags.length > 3 ? (
                            <span className="text-[10px] text-muted-foreground">
                              +{m.tags.length - 3}
                            </span>
                          ) : null}
                        </div>
                      ) : !m.logical_key ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      {m.has_embedding ? (
                        <Badge
                          variant="outline"
                          className="gap-1 border-emerald-500/30 text-[11px] text-emerald-600 dark:text-emerald-400"
                        >
                          <Sparkles className="size-2.5" />
                          embedded
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="text-[11px] text-muted-foreground"
                        >
                          no vector
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                      {new Date(m.updated_at).toLocaleDateString()}
                    </TableCell>
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => void togglePin(m)}
                          aria-label={m.pinned ? "Unpin memory" : "Pin memory"}
                        >
                          {m.pinned ? (
                            <PinOff className="size-3.5 text-amber-500" />
                          ) : (
                            <Pin className="size-3.5" />
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => openMemory(m, "edit")}
                          aria-label="Edit memory"
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        {m.status === "active" ? (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => setArchiveTarget(m)}
                            aria-label="Archive memory"
                          >
                            <Archive className="size-3.5" />
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>

        {total > 0 ? (
          <CardFooter className="flex items-center justify-between py-3">
            <span className="text-xs text-muted-foreground tabular-nums">
              Showing {rangeStart}–{rangeEnd} of {total}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                <ChevronLeft className="size-3.5" />
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={offset + PAGE_SIZE >= total || loading}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </CardFooter>
        ) : null}
      </Card>

      {/* Detail / Edit Sheet */}
      <Sheet
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
          {selected ? (
            <>
              <SheetHeader className="space-y-2 border-b pb-4">
                <div className="flex flex-wrap items-center gap-1.5 pr-8">
                  <Badge variant="secondary">{selected.scope}</Badge>
                  <Badge
                    variant="outline"
                    className={
                      selected.origin === "external_unverified"
                        ? "border-amber-500/40 text-amber-700 dark:text-amber-400"
                        : "font-mono text-xs"
                    }
                  >
                    {originBadgeLabel(selected.origin ?? "agent")}
                  </Badge>
                  {selected.project_slug ? (
                    <Badge variant="outline" className="font-mono text-xs">
                      {selected.project_slug}
                    </Badge>
                  ) : null}
                  {selected.has_embedding ? (
                    <Badge
                      variant="outline"
                      className="gap-1 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                    >
                      <Sparkles className="size-2.5" />
                      embedded
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="text-muted-foreground">
                      no vector
                    </Badge>
                  )}
                  {selected.pinned ? (
                    <Badge
                      variant="outline"
                      className="gap-1 border-amber-500/30 text-amber-600 dark:text-amber-400"
                    >
                      <Pin className="size-2.5" />
                      pinned
                    </Badge>
                  ) : null}
                  {selected.memory_type ? (
                    <Badge variant="outline" className="font-mono text-xs">
                      {selected.memory_type}
                    </Badge>
                  ) : null}
                  {selected.expires_at ? (() => {
                    const exp = formatExpiry(selected.expires_at);
                    return (
                      <Badge
                        variant="outline"
                        className={
                          exp.expired
                            ? "gap-1 border-destructive/40 text-destructive"
                            : "gap-1 border-amber-500/30 text-amber-600 dark:text-amber-400"
                        }
                      >
                        <Clock className="size-2.5" />
                        {exp.label}
                      </Badge>
                    );
                  })() : null}
                </div>
                <SheetTitle className="pr-8">{selected.title}</SheetTitle>
                <SheetDescription className="flex flex-wrap items-center gap-1 font-mono text-xs">
                  <span className="truncate">{selected.id}</span>
                  <CopyButton value={selected.id} toastMessage="UUID copied" />
                </SheetDescription>
              </SheetHeader>

              <div className="flex items-center justify-between px-4 pt-3">
                <div className="inline-flex rounded-lg bg-muted p-0.5">
                  <Button
                    size="xs"
                    variant={sheetMode === "view" ? "secondary" : "ghost"}
                    onClick={() => setSheetMode("view")}
                  >
                    <Eye className="size-3" />
                    View
                  </Button>
                  <Button
                    size="xs"
                    variant={sheetMode === "edit" ? "secondary" : "ghost"}
                    onClick={() => setSheetMode("edit")}
                  >
                    <Pencil className="size-3" />
                    Edit
                  </Button>
                  <Button
                    size="xs"
                    variant={sheetMode === "history" ? "secondary" : "ghost"}
                    onClick={() => void openHistory(selected)}
                  >
                    <History className="size-3" />
                    History
                  </Button>
                </div>
                <CopyButton
                  value={selected.content}
                  label="Copy content"
                  variant="outline"
                  toastMessage="Content copied"
                />
              </div>

              {sheetMode === "view" ? (
                <div className="flex-1 space-y-4 px-4 py-4">
                  {selected.stale_detected_at ? (
                    <Alert className="border-amber-500/40 bg-amber-500/5">
                      <AlertTriangle className="size-4 text-amber-600 dark:text-amber-400" />
                      <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <span className="text-xs text-foreground">
                          {selected.stale_reason ??
                            "Referenced code changed since this memory was last verified."}
                        </span>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={verifying}
                          onClick={async () => {
                            setVerifying(true);
                            try {
                              const res = await fetch(
                                `/api/memories/${selected.id}`,
                                {
                                  method: "PATCH",
                                  headers: {
                                    "content-type": "application/json",
                                  },
                                  body: JSON.stringify({ mark_verified: true }),
                                },
                              );
                              const data = (await res.json()) as {
                                memory?: MemoryRow;
                                error?: { message: string };
                              };
                              if (!res.ok) {
                                toast.error(
                                  data.error?.message ??
                                    "Failed to mark verified",
                                );
                                return;
                              }
                              if (data.memory) {
                                setSelected((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        verified_at: data.memory!.verified_at,
                                        stale_reason: null,
                                        stale_detected_at: null,
                                      }
                                    : null,
                                );
                              }
                              toast.success("Memory marked as verified");
                              await load();
                            } catch {
                              toast.error("Network error while verifying");
                            } finally {
                              setVerifying(false);
                            }
                          }}
                        >
                          {verifying ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <CheckCircle2 className="size-3" />
                          )}
                          Mark verified
                        </Button>
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {selected.code_refs && selected.code_refs.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <Code2 className="size-3.5" />
                        Code references
                      </div>
                      <div className="flex flex-col gap-1">
                        {selected.code_refs.map((ref, idx) => (
                          <code
                            key={`${ref.path}-${ref.symbol ?? ""}-${idx}`}
                            className="rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-[11px]"
                          >
                            {ref.path}
                            {ref.symbol ? `#${ref.symbol}` : ""}
                          </code>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {selected.logical_key ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-muted-foreground">
                        Logical key
                      </div>
                      <code className="block rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs">
                        {selected.logical_key}
                      </code>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">
                      Content
                    </div>
                    <pre className="max-h-[420px] overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
                      {selected.content}
                    </pre>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      Tags
                    </div>
                    {selected.tags.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {selected.tags.map((tag) => (
                          <Badge
                            key={tag}
                            variant="outline"
                            className="font-mono text-xs"
                          >
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">No tags</p>
                    )}
                  </div>

                  <Separator />

                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <div className="text-muted-foreground">Status</div>
                      <div className="mt-0.5 font-medium">{selected.status}</div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Updated</div>
                      <div className="mt-0.5 font-medium tabular-nums">
                        {new Date(selected.updated_at).toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Type</div>
                      <div className="mt-0.5 font-mono font-medium">
                        {selected.memory_type ?? "—"}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Origin</div>
                      <div className="mt-0.5 font-mono font-medium">
                        {selected.origin ?? "agent"}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Expires</div>
                      <div className="mt-0.5 font-medium tabular-nums">
                        {selected.expires_at
                          ? new Date(selected.expires_at).toLocaleString()
                          : "Never"}
                      </div>
                    </div>
                  </div>
                </div>
              ) : sheetMode === "history" ? (
                <div className="flex-1 space-y-4 px-4 py-4">
                  {revisionsLoading ? (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      Loading revisions…
                    </div>
                  ) : revisions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No revisions yet. Context updates via upsert create
                      snapshots here.
                    </p>
                  ) : (
                    (() => {
                      const active =
                        revisions.find((r) => r.id === selectedRevisionId) ??
                        revisions[0]!;
                      const diff = lineDiff(active.content, selected.content);
                      return (
                        <div className="space-y-4">
                          <div className="space-y-1.5">
                            <div className="text-xs font-medium text-muted-foreground">
                              Revisions (newest first)
                            </div>
                            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-1">
                              {revisions.map((rev) => (
                                <button
                                  key={rev.id}
                                  type="button"
                                  className={`flex w-full items-start justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                                    rev.id === active.id
                                      ? "bg-muted"
                                      : "hover:bg-muted/50"
                                  }`}
                                  onClick={() => setSelectedRevisionId(rev.id)}
                                >
                                  <div className="min-w-0">
                                    <div className="font-medium">
                                      v{rev.version} · {rev.title}
                                    </div>
                                    <div className="truncate text-muted-foreground">
                                      {rev.source_agent}
                                    </div>
                                  </div>
                                  <div className="shrink-0 tabular-nums text-muted-foreground">
                                    {new Date(rev.created_at).toLocaleString()}
                                  </div>
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2">
                            <div className="text-xs text-muted-foreground">
                              Diff vs current (red removed, green added)
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={restoringRevision}
                              onClick={() => void restoreRevision(active)}
                            >
                              {restoringRevision ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="size-3.5" />
                              )}
                              Restore v{active.version}
                            </Button>
                          </div>

                          <pre className="max-h-[360px] overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed">
                            {diff.map((line, idx) => (
                              <div
                                key={`${line.type}-${idx}`}
                                className={
                                  line.type === "add"
                                    ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300"
                                    : line.type === "del"
                                      ? "bg-destructive/10 text-destructive"
                                      : "text-foreground"
                                }
                              >
                                <span className="mr-2 inline-block w-3 select-none text-muted-foreground">
                                  {line.type === "add"
                                    ? "+"
                                    : line.type === "del"
                                      ? "−"
                                      : " "}
                                </span>
                                {line.text || " "}
                              </div>
                            ))}
                          </pre>
                        </div>
                      );
                    })()
                  )}
                </div>
              ) : (
                <form
                  id="edit-memory-form"
                  className="flex-1 space-y-4 px-4 py-4"
                  onSubmit={(e) => void onSaveEdit(e)}
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-title">Title</Label>
                    <Input
                      id="edit-title"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      required
                      minLength={3}
                      maxLength={140}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-content">Content</Label>
                    <Textarea
                      id="edit-content"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      required
                      rows={10}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-tags">Tags (comma-separated)</Label>
                    <Input
                      id="edit-tags"
                      value={editTags}
                      onChange={(e) => setEditTags(e.target.value)}
                      placeholder="engram, mcp, ops"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-type">Type</Label>
                      <Select
                        value={editType}
                        onValueChange={(v) => {
                          if (v !== null) setEditType(v);
                        }}
                      >
                        <SelectTrigger id="edit-type" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_TYPE}>None</SelectItem>
                          {MEMORY_TYPES.map((t) => (
                            <SelectItem key={t} value={t}>
                              {t}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-origin">Origin</Label>
                      <Select
                        value={editOrigin}
                        onValueChange={(v) => {
                          if (v !== null) setEditOrigin(v as MemoryOrigin);
                        }}
                      >
                        <SelectTrigger id="edit-origin" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {MEMORY_ORIGINS.map((o) => (
                            <SelectItem key={o} value={o}>
                              {o}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="edit-expires">Expires at</Label>
                        {editExpiresAt ? (
                          <button
                            type="button"
                            className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                            onClick={() => setEditExpiresAt("")}
                          >
                            Clear
                          </button>
                        ) : null}
                      </div>
                      <Input
                        id="edit-expires"
                        type="datetime-local"
                        value={editExpiresAt}
                        onChange={(e) => setEditExpiresAt(e.target.value)}
                        className="text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between rounded-lg border px-3 py-2.5">
                    <div className="space-y-0.5">
                      <Label htmlFor="edit-pinned" className="cursor-pointer">
                        Pinned
                      </Label>
                      <p className="text-xs text-muted-foreground">
                        Prioritize this memory in briefs and lists.
                      </p>
                    </div>
                    <Switch
                      id="edit-pinned"
                      checked={editPinned}
                      onCheckedChange={setEditPinned}
                    />
                  </div>
                </form>
              )}

              <SheetFooter className="border-t bg-muted/30">
                {sheetMode === "edit" ? (
                  <div className="flex w-full items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      onClick={() => setSheetMode("view")}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      form="edit-memory-form"
                      disabled={savingEdit}
                    >
                      {savingEdit ? (
                        <>
                          <Loader2 className="size-4 animate-spin" />
                          Saving…
                        </>
                      ) : (
                        "Save changes"
                      )}
                    </Button>
                  </div>
                ) : sheetMode === "history" ? (
                  <div className="flex w-full items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setSheetMode("view")}
                    >
                      Back to view
                    </Button>
                  </div>
                ) : (
                  <div className="flex w-full items-center justify-between gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void togglePin(selected)}
                    >
                      {selected.pinned ? (
                        <>
                          <PinOff className="size-3.5" />
                          Unpin
                        </>
                      ) : (
                        <>
                          <Pin className="size-3.5" />
                          Pin
                        </>
                      )}
                    </Button>
                    {selected.status === "active" ? (
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => setArchiveTarget(selected)}
                      >
                        <Archive className="size-3.5" />
                        Archive
                      </Button>
                    ) : null}
                  </div>
                )}
              </SheetFooter>
            </>
          ) : null}
        </SheetContent>
      </Sheet>

      {/* Create Memory Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New memory</DialogTitle>
            <DialogDescription>
              Save a durable lesson or upsert keyed project context.
            </DialogDescription>
          </DialogHeader>
          <Tabs
            value={createTab}
            onValueChange={(v) => setCreateTab(v as "lesson" | "context")}
          >
            <TabsList className="w-full">
              <TabsTrigger value="lesson" className="flex-1">
                Lesson
              </TabsTrigger>
              <TabsTrigger value="context" className="flex-1">
                Project context
              </TabsTrigger>
            </TabsList>

            <TabsContent value="lesson" className="pt-3">
              <form
                className="space-y-4"
                onSubmit={(e) => void onCreateLesson(e)}
              >
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="lesson-scope">Scope</Label>
                    <Select
                      value={lessonScope}
                      onValueChange={(v) => {
                        if (v === "workspace" || v === "user") {
                          setLessonScope(v);
                        }
                      }}
                    >
                      <SelectTrigger id="lesson-scope" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="workspace">workspace</SelectItem>
                        <SelectItem value="user">user (personal)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-end pb-1">
                    <div className="flex items-center gap-2">
                      <Switch
                        id="lesson-pinned"
                        checked={lessonPinned}
                        onCheckedChange={setLessonPinned}
                      />
                      <Label
                        htmlFor="lesson-pinned"
                        className="cursor-pointer font-normal"
                      >
                        Pin memory
                      </Label>
                    </div>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lesson-title">Title</Label>
                  <Input
                    id="lesson-title"
                    value={lessonTitle}
                    onChange={(e) => setLessonTitle(e.target.value)}
                    required
                    minLength={3}
                    maxLength={140}
                    placeholder="Concise, actionable rule"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lesson-content">Content</Label>
                  <Textarea
                    id="lesson-content"
                    value={lessonContent}
                    onChange={(e) => setLessonContent(e.target.value)}
                    required
                    rows={5}
                    placeholder="Details, rationale, and invariants…"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lesson-tags">Tags (comma-separated)</Label>
                  <Input
                    id="lesson-tags"
                    value={lessonTags}
                    onChange={(e) => setLessonTags(e.target.value)}
                    required
                    placeholder="style, ops, security"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="lesson-type">Type (optional)</Label>
                    <Select
                      value={lessonType}
                      onValueChange={(v) => {
                        if (v !== null) setLessonType(v);
                      }}
                    >
                      <SelectTrigger id="lesson-type" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NO_TYPE}>None</SelectItem>
                        {MEMORY_TYPES.map((t) => (
                          <SelectItem key={t} value={t}>
                            {t}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="lesson-origin">Origin</Label>
                    <Select
                      value={lessonOrigin}
                      onValueChange={(v) => {
                        if (v !== null) setLessonOrigin(v as MemoryOrigin);
                      }}
                    >
                      <SelectTrigger id="lesson-origin" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {MEMORY_ORIGINS.map((o) => (
                          <SelectItem key={o} value={o}>
                            {o}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="lesson-ttl">Expiration</Label>
                    <Select
                      value={lessonTtl}
                      onValueChange={(v) => {
                        if (v !== null) setLessonTtl(v);
                      }}
                    >
                      <SelectTrigger id="lesson-ttl" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TTL_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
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
                        Saving…
                      </>
                    ) : (
                      "Save lesson"
                    )}
                  </Button>
                </DialogFooter>
              </form>
            </TabsContent>

            <TabsContent value="context" className="pt-3">
              <form
                className="space-y-4"
                onSubmit={(e) => void onCreateContext(e)}
              >
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ctx-project">Project</Label>
                    {projects.length > 0 ? (
                      <Select
                        value={ctxProject}
                        onValueChange={(v) => {
                          if (v !== null) setCtxProject(v);
                        }}
                      >
                        <SelectTrigger id="ctx-project" className="w-full">
                          <SelectValue placeholder="Select project" />
                        </SelectTrigger>
                        <SelectContent>
                          {projects.map((p) => (
                            <SelectItem key={p.id} value={p.slug}>
                              {p.slug}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        id="ctx-project"
                        value={ctxProject}
                        onChange={(e) => setCtxProject(e.target.value)}
                        required
                        placeholder="project-slug"
                        className="font-mono text-xs"
                      />
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ctx-key">Logical key</Label>
                    <Input
                      id="ctx-key"
                      value={ctxKey}
                      onChange={(e) => setCtxKey(e.target.value)}
                      required
                      placeholder="handoff/latest"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ctx-title">Title</Label>
                  <Input
                    id="ctx-title"
                    value={ctxTitle}
                    onChange={(e) => setCtxTitle(e.target.value)}
                    required
                    minLength={3}
                    maxLength={140}
                    placeholder="Current status summary"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ctx-content">Content</Label>
                  <Textarea
                    id="ctx-content"
                    value={ctxContent}
                    onChange={(e) => setCtxContent(e.target.value)}
                    required
                    rows={5}
                    placeholder="Markdown content…"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ctx-tags">Tags (optional)</Label>
                  <Input
                    id="ctx-tags"
                    value={ctxTags}
                    onChange={(e) => setCtxTags(e.target.value)}
                    placeholder="status, handoff"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ctx-type">Type (optional)</Label>
                    <Select
                      value={ctxType}
                      onValueChange={(v) => {
                        if (v !== null) setCtxType(v);
                      }}
                    >
                      <SelectTrigger id="ctx-type" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NO_TYPE}>None</SelectItem>
                        {MEMORY_TYPES.map((t) => (
                          <SelectItem key={t} value={t}>
                            {t}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ctx-origin">Origin</Label>
                    <Select
                      value={ctxOrigin}
                      onValueChange={(v) => {
                        if (v !== null) setCtxOrigin(v as MemoryOrigin);
                      }}
                    >
                      <SelectTrigger id="ctx-origin" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {MEMORY_ORIGINS.map((o) => (
                          <SelectItem key={o} value={o}>
                            {o}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ctx-ttl">Expiration</Label>
                    <Select
                      value={ctxTtl}
                      onValueChange={(v) => {
                        if (v !== null) setCtxTtl(v);
                      }}
                    >
                      <SelectTrigger id="ctx-ttl" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TTL_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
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
                        Saving…
                      </>
                    ) : (
                      "Upsert context"
                    )}
                  </Button>
                </DialogFooter>
              </form>
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>

      {/* Archive confirmation */}
      <AlertDialog
        open={Boolean(archiveTarget)}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive this memory?</AlertDialogTitle>
            <AlertDialogDescription>
              &ldquo;{archiveTarget?.title}&rdquo; will be marked archived and
              excluded from active briefs and vector search.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={archiving}
              onClick={() => {
                if (archiveTarget) void archive(archiveTarget);
              }}
            >
              {archiving ? "Archiving…" : "Archive memory"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
