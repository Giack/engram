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
import { Switch } from "@/components/ui/switch";

type EmbeddingsMode = "none" | "zero_retention" | "standard";
type SecretScanMode = "block" | "redact" | "off";
type Role = "owner" | "admin" | "member";

interface Workspace {
  id: string;
  slug: string;
  name: string;
  plan: string;
  embeddings_mode: EmbeddingsMode;
  secret_scan_mode: SecretScanMode;
  allow_personal_lessons_overlay: boolean;
  external_org_id: string | null;
  created_at: string;
}

const SECRET_SCAN_OPTIONS: {
  value: SecretScanMode;
  title: string;
  description: string;
}[] = [
  {
    value: "block",
    title: "Block writes (recommended)",
    description:
      "Reject writes containing detected credentials or secrets (422 secret_detected).",
  },
  {
    value: "redact",
    title: "Redact automatically",
    description:
      "Replace detected secrets with [REDACTED:<rule>] before embedding or persisting.",
  },
  {
    value: "off",
    title: "Disabled",
    description: "Skip secret scanning on memory writes.",
  },
];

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
  const [role, setRole] = useState<Role>("member");
  const [embeddingsMode, setEmbeddingsMode] =
    useState<EmbeddingsMode>("standard");
  const [secretScanMode, setSecretScanMode] =
    useState<SecretScanMode>("block");
  const [overlayEnabled, setOverlayEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/workspace");
      const data = (await res.json()) as {
        workspace?: Workspace;
        role?: Role;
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
        setSecretScanMode(data.workspace.secret_scan_mode ?? "block");
        setOverlayEnabled(data.workspace.allow_personal_lessons_overlay);
      }
      if (data.role) {
        setRole(data.role);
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
        body: JSON.stringify({
          embeddings_mode: embeddingsMode,
          secret_scan_mode: secretScanMode,
          allow_personal_lessons_overlay: overlayEnabled,
        }),
      });
      const data = (await res.json()) as {
        workspace?: Workspace;
        role?: Role;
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
        setSecretScanMode(data.workspace.secret_scan_mode ?? "block");
        setOverlayEnabled(data.workspace.allow_personal_lessons_overlay);
      }
      if (data.role) {
        setRole(data.role);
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

  const canEdit = role === "owner" || role === "admin";
  const unchanged =
    embeddingsMode === workspace.embeddings_mode &&
    secretScanMode === workspace.secret_scan_mode &&
    overlayEnabled === workspace.allow_personal_lessons_overlay;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">
            Workspace settings
          </h1>
          <Badge variant="outline">{role}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          {workspace.name} ·{" "}
          <span className="font-mono text-xs">{workspace.slug}</span>
        </p>
      </div>

      {!canEdit ? (
        <Alert>
          <AlertCircle className="size-4" />
          <AlertDescription>
            Read-only view. Only workspace owners and admins can modify
            workspace settings.
          </AlertDescription>
        </Alert>
      ) : null}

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
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">
                Secret scanning
              </dt>
              <dd>
                <Badge variant="outline" className="font-mono text-xs">
                  {workspace.secret_scan_mode}
                </Badge>
              </dd>
            </div>
            <div className="space-y-1">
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

      <form onSubmit={(e) => void onSave(e)} className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Personal lessons overlay</CardTitle>
            <CardDescription>
              Allow workspace members to overlay their private{" "}
              <code className="font-mono text-xs">scope=user</code> lessons in
              briefs and searches inside this workspace.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between gap-4 rounded-lg border bg-muted/30 p-3.5">
              <div className="space-y-0.5">
                <div className="text-sm font-medium text-foreground">
                  {overlayEnabled ? "Enabled" : "Disabled"}
                </div>
                <p className="text-xs text-muted-foreground">
                  {overlayEnabled
                    ? "Members see only their own personal lessons alongside shared workspace memory."
                    : "Cross-workspace personal lessons are hidden for all members in this workspace."}
                </p>
              </div>
              <Switch
                aria-label="Allow personal lessons overlay"
                checked={overlayEnabled}
                disabled={!canEdit}
                onCheckedChange={setOverlayEnabled}
              />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Secret scanning guardrail</CardTitle>
            <CardDescription>
              Protect shared memory from accidental API keys, tokens, private
              keys, and database credentials before embedding or persisting.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {SECRET_SCAN_OPTIONS.map((opt) => {
              const selected = secretScanMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={!canEdit}
                  onClick={() => setSecretScanMode(opt.value)}
                  className={
                    selected
                      ? "flex w-full items-start justify-between gap-3 rounded-lg border border-primary bg-primary/5 p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                      : "flex w-full items-start justify-between gap-3 rounded-lg border bg-background p-3.5 text-left transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-60"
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
        </Card>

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
                  disabled={!canEdit}
                  onClick={() => setEmbeddingsMode(opt.value)}
                  className={
                    selected
                      ? "flex w-full items-start justify-between gap-3 rounded-lg border border-primary bg-primary/5 p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                      : "flex w-full items-start justify-between gap-3 rounded-lg border bg-background p-3.5 text-left transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-60"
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
              {!canEdit
                ? "Owner or admin role required to save changes."
                : unchanged
                  ? "All changes saved."
                  : "Unsaved changes ready to save."}
            </span>
            <Button type="submit" disabled={!canEdit || unchanged || saving}>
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
