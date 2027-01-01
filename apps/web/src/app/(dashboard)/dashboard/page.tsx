import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  Code2,
  Cpu,
  FolderKanban,
  KeyRound,
  Pin,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  getWorkspace,
  getWorkspaceTrustStats,
  listApiKeys,
  listMemories,
  memoryOps,
} from "@engram/core";
import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { mcpResourceUrl } from "@/lib/auth";
import { getAppPool } from "@/lib/db";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

function formatRelativeDate(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

const EMBEDDING_MODE_LABEL: Record<string, string> = {
  none: "Disabled",
  zero_retention: "Zero retention",
  standard: "Standard",
};

export default async function DashboardPage(): Promise<React.ReactElement> {
  const { authContext, session } = await requireDashboardAuth();
  const pool = getAppPool();

  const [{ workspace }, { projects }, { api_keys }, memoriesRes, trustStats] =
    await Promise.all([
      getWorkspace(pool, authContext),
      memoryOps.projectList(pool, authContext, { include_archived: false }),
      listApiKeys(pool, authContext),
      listMemories(pool, authContext, {
        status: "active",
        limit: 100,
        offset: 0,
      }),
      getWorkspaceTrustStats(pool, authContext),
    ]);

  const activeKeys = api_keys.filter((k) => !k.revoked_at).length;
  const totalMemories = memoriesRes.total;
  const sampledCount = memoriesRes.memories.length;
  const embeddedCount = memoriesRes.memories.filter(
    (m) => m.has_embedding,
  ).length;
  const embedPct =
    sampledCount > 0 ? Math.round((embeddedCount / sampledCount) * 100) : 0;
  const recentMemories = memoriesRes.memories.slice(0, 6);
  const mcpUrl = mcpResourceUrl();

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
            <Badge variant="outline" className="font-mono text-xs">
              {workspace.slug}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Signed in as {session.user.email} · {workspace.plan} plan
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/api-keys"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-sm font-medium transition-colors hover:bg-muted dark:border-input dark:bg-input/30 dark:hover:bg-input/50"
          >
            <KeyRound className="size-3.5" />
            Manage keys
          </Link>
          <Link
            href="/memories"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
          >
            <Plus className="size-3.5" />
            Browse memories
          </Link>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Active projects</CardDescription>
            <FolderKanban className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="text-2xl font-semibold tabular-nums">
              {projects.length}
            </div>
            <Link
              href="/projects"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              Manage projects <ArrowRight className="size-3" />
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Active memories</CardDescription>
            <Brain className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="text-2xl font-semibold tabular-nums">
              {totalMemories}
            </div>
            <p className="text-xs text-muted-foreground">
              {sampledCount > 0 ? (
                <>
                  {embeddedCount}/{sampledCount} embedded ({embedPct}%)
                  {totalMemories > sampledCount ? " in latest 100" : ""}
                </>
              ) : (
                "No active memories yet"
              )}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Active API keys</CardDescription>
            <KeyRound className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="text-2xl font-semibold tabular-nums">
              {activeKeys}
            </div>
            <Link
              href="/api-keys"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {api_keys.length - activeKeys} revoked{" "}
              <ArrowRight className="size-3" />
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Embeddings mode</CardDescription>
            <Cpu className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="text-xl font-semibold">
              {EMBEDDING_MODE_LABEL[workspace.embeddings_mode] ??
                workspace.embeddings_mode}
            </div>
            <Link
              href="/settings"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              Configure <ArrowRight className="size-3" />
            </Link>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Est. tokens saved (month)</CardDescription>
            <Sparkles className="size-4 text-emerald-500" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="text-2xl font-semibold tabular-nums">
              {trustStats.estimated_tokens_saved_month.toLocaleString("en-US")}
            </div>
            <p className="text-xs text-muted-foreground">
              {trustStats.reads_this_month.toLocaleString("en-US")} reads ·{" "}
              {trustStats.brief_tokens_out_this_month.toLocaleString("en-US")}{" "}
              brief tokens out
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Code-grounded &amp; drift</CardDescription>
            {trustStats.stale_count > 0 ? (
              <AlertTriangle className="size-4 text-amber-500" />
            ) : (
              <Code2 className="size-4 text-muted-foreground" />
            )}
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-2xl font-semibold tabular-nums">
                {trustStats.code_grounded_count}
              </span>
              {trustStats.stale_count > 0 ? (
                <Badge
                  variant="outline"
                  className="border-amber-500/40 text-[11px] text-amber-700 dark:text-amber-400"
                >
                  {trustStats.stale_count} drifted
                </Badge>
              ) : (
                <Badge variant="outline" className="text-[11px] text-muted-foreground">
                  0 drifted
                </Badge>
              )}
            </div>
            <Link
              href={
                trustStats.stale_count > 0
                  ? "/memories?lifecycle=drifted"
                  : "/memories"
              }
              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {trustStats.stale_count > 0
                ? "Review drifted memories"
                : "Browse code-grounded memories"}{" "}
              <ArrowRight className="size-3" />
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardDescription>Security &amp; trust posture</CardDescription>
            <ShieldCheck className="size-4 text-emerald-500" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xl font-semibold capitalize">
                {workspace.secret_scan_mode}
              </span>
              <Badge variant="outline" className="font-mono text-[11px]">
                secrets
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {trustStats.untrusted_count} fenced untrusted ·{" "}
              {trustStats.verified_count} verified
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between">
            <div className="space-y-0.5">
              <CardTitle>Recent memories</CardTitle>
              <CardDescription>
                Latest active context and lessons across your workspace.
              </CardDescription>
            </div>
            <Link
              href="/memories"
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              View all <ArrowRight className="size-3" />
            </Link>
          </CardHeader>
          <CardContent>
            {recentMemories.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-lg border border-dashed py-10 text-center">
                <Brain className="mb-2 size-6 text-muted-foreground" />
                <p className="text-sm font-medium">No memories yet</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Create a lesson or project context entry from the Memories
                  page.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-border">
                {recentMemories.map((m) => (
                  <Link
                    key={m.id}
                    href="/memories"
                    className="group flex flex-col gap-1.5 py-3 transition-colors first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        {m.pinned ? (
                          <Pin className="size-3 shrink-0 text-amber-500" />
                        ) : null}
                        <span className="truncate text-sm font-medium text-foreground group-hover:underline">
                          {m.title}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary" className="text-[11px]">
                          {m.scope}
                        </Badge>
                        {m.project_slug ? (
                          <Badge
                            variant="outline"
                            className="font-mono text-[11px]"
                          >
                            {m.project_slug}
                          </Badge>
                        ) : null}
                        {m.logical_key ? (
                          <span className="truncate font-mono text-[11px] text-muted-foreground">
                            {m.logical_key}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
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
                          fts only
                        </Badge>
                      )}
                      <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                        {formatRelativeDate(m.updated_at)}
                      </span>
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="space-y-0.5">
            <CardTitle>MCP Connection</CardTitle>
            <CardDescription>
              Connect AI agents to this Engram workspace.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                Server endpoint
              </div>
              <div className="flex items-center gap-1.5 rounded-lg border bg-muted/50 py-1.5 pr-1.5 pl-2.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                  {mcpUrl}
                </code>
                <CopyButton value={mcpUrl} toastMessage="MCP URL copied" />
              </div>
            </div>

            <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldCheck className="size-3.5 text-emerald-500" />
                Dual authentication
              </div>
              <p className="leading-relaxed text-muted-foreground">
                Supports interactive OAuth 2.1 (PKCE + DCR) for browser-capable
                MCP clients and{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
                  Bearer sk_…
                </code>{" "}
                API keys for headless agents.
              </p>
            </div>

            <div className="flex flex-col gap-1.5 pt-1">
              <Link
                href="/api-keys"
                className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs font-medium transition-colors hover:bg-muted"
              >
                <span>Mint scoped API key</span>
                <ArrowRight className="size-3.5 text-muted-foreground" />
              </Link>
              <Link
                href="/settings"
                className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs font-medium transition-colors hover:bg-muted"
              >
                <span>Embeddings & workspace settings</span>
                <ArrowRight className="size-3.5 text-muted-foreground" />
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
