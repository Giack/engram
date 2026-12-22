"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { AlertCircle, Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

type EmbeddingsMode = "none" | "zero_retention" | "standard";

interface Workspace {
  id: string;
  slug: string;
  name: string;
  plan: string;
  embeddings_mode: EmbeddingsMode;
  allow_personal_lessons_overlay: boolean;
  external_org_id: string | null;
  created_at: string;
}

const EMBEDDING_OPTIONS: {
  value: EmbeddingsMode;
  title: string;
  description: string;
}[] = [
  {
    value: "none",
    title: "Disabled (none)",
    description:
      "Vector embeddings are disabled. Search relies strictly on Postgres full-text search (FTS).",
  },
  {
    value: "zero_retention",
    title: "Zero retention",
    description:
      "Generate vector embeddings using providers configured with a zero-data-retention policy.",
  },
  {
    value: "standard",
    title: "Standard",
    description:
      "Hybrid search enabled with standard vector embeddings persisted alongside each memory.",
  },
];

export default function SettingsPage(): React.ReactElement {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [embeddingsMode, setEmbeddingsMode] =
    useState<EmbeddingsMode>("standard");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/workspace");
      const data = (await res.json()) as {
        workspace?: Workspace;
        error?: { message: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? "Failed to load workspace";
        setError(msg);
        toast.error(msg);
        return;
      }
      if (data.workspace) {
        setWorkspace(data.workspace);
        setEmbeddingsMode(data.workspace.embeddings_mode);
      }
      setError(null);
    } catch {
      const msg = "Network error while loading workspace";
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSave(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/workspace", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ embeddings_mode: embeddingsMode }),
      });
      const data = (await res.json()) as {
        workspace?: Workspace;
        error?: { message: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? "Update failed";
        setError(msg);
        toast.error(msg);
        return;
      }
      if (data.workspace) {
        setWorkspace(data.workspace);
        setEmbeddingsMode(data.workspace.embeddings_mode);
      }
      setError(null);
      toast.success("Workspace settings updated");
    } catch {
      toast.error("Network error while saving settings");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="space-y-2">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-44 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }

  if (!workspace) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">
          Workspace settings
        </h1>
        {error ? (
          <Alert variant="destructive">
            <AlertCircle className="size-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    );
  }

  const unchanged = embeddingsMode === workspace.embeddings_mode;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">
          Workspace settings
        </h1>
        <p className="text-sm text-muted-foreground">
          {workspace.name} ·{" "}
          <span className="font-mono text-xs">{workspace.slug}</span>
        </p>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Workspace details</CardTitle>
          <CardDescription>
            Identifiers and tenant defaults provisioned for this workspace.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">
                Slug
              </dt>
              <dd className="flex items-center gap-1.5">
                <code className="font-mono text-sm">{workspace.slug}</code>
                <CopyButton
                  value={workspace.slug}
                  toastMessage="Workspace slug copied"
                />
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">
                Plan
              </dt>
              <dd>
                <Badge variant="secondary">{workspace.plan}</Badge>
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">
                External org ID
              </dt>
              <dd className="flex items-center gap-1.5">
                <code className="truncate font-mono text-xs text-muted-foreground">
                  {workspace.external_org_id ?? "—"}
                </code>
                {workspace.external_org_id ? (
                  <CopyButton
                    value={workspace.external_org_id}
                    toastMessage="Org ID copied"
                  />
                ) : null}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">
                Personal lessons overlay
              </dt>
              <dd>
                {workspace.allow_personal_lessons_overlay ? (
                  <Badge
                    variant="outline"
                    className="border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                  >
                    Enabled
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-muted-foreground">
                    Disabled
                  </Badge>
                )}
              </dd>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <dt className="text-xs font-medium text-muted-foreground">
                Created
              </dt>
              <dd className="text-sm tabular-nums">
                {new Date(workspace.created_at).toLocaleString()}
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <form onSubmit={(e) => void onSave(e)}>
        <Card>
          <CardHeader>
            <CardTitle>Embeddings configuration</CardTitle>
            <CardDescription>
              Control how new and updated memories are indexed for hybrid
              retrieval.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {EMBEDDING_OPTIONS.map((opt) => {
              const selected = embeddingsMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setEmbeddingsMode(opt.value)}
                  className={
                    selected
                      ? "flex w-full items-start justify-between gap-3 rounded-lg border border-primary bg-primary/5 p-3.5 text-left transition-colors"
                      : "flex w-full items-start justify-between gap-3 rounded-lg border bg-background p-3.5 text-left transition-colors hover:bg-muted/50"
                  }
                >
                  <div className="space-y-0.5">
                    <div className="text-sm font-medium text-foreground">
                      {opt.title}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {opt.description}
                    </p>
                  </div>
                  <div
                    className={
                      selected
                        ? "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                        : "mt-0.5 size-4 shrink-0 rounded-full border border-input"
                    }
                  >
                    {selected ? <Check className="size-2.5" /> : null}
                  </div>
                </button>
              );
            })}
          </CardContent>
          <CardFooter className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">
              {unchanged
                ? "All changes saved."
                : `Unsaved change: ${workspace.embeddings_mode} → ${embeddingsMode}`}
            </span>
            <Button type="submit" disabled={unchanged || saving}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Saving…
                </>
              ) : (
                "Save changes"
              )}
            </Button>
          </CardFooter>
        </Card>
      </form>
    </div>
  );
}
