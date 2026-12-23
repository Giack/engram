"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AlertCircle, Layers, Loader2, LogOut, MailCheck } from "lucide-react";
import { toast } from "sonner";
import { ThemeToggle } from "@/components/theme-toggle";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { authClient } from "@/lib/auth-client";

interface InvitationDetails {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string | Date;
  organizationName: string;
  organizationSlug: string;
  inviterEmail: string;
}

export default function AcceptInvitationPage(): React.ReactElement {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params.id;

  const [invitation, setInvitation] = useState<InvitationDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [acting, setActing] = useState<"accept" | "reject" | "signout" | null>(
    null,
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    authClient.organization
      .getInvitation({ query: { id } })
      .then(({ data, error: err }) => {
        if (!active) return;
        if (err || !data) {
          setError(
            err?.message ||
              "This invitation could not be found, has expired, or belongs to a different email address.",
          );
          setInvitation(null);
          return;
        }
        setInvitation(data as InvitationDetails);
        setError(null);
      })
      .catch(() => {
        if (!active) return;
        setError("Network error while loading invitation.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id]);

  async function decide(accept: boolean): Promise<void> {
    setActing(accept ? "accept" : "reject");
    try {
      const result = accept
        ? await authClient.organization.acceptInvitation({ invitationId: id })
        : await authClient.organization.rejectInvitation({ invitationId: id });
      if (result.error) {
        setError(result.error.message || "Failed to process invitation");
        return;
      }
      toast.success(
        accept
          ? `Joined ${invitation?.organizationName ?? "workspace"}`
          : "Invitation declined",
      );
      router.push("/dashboard");
      router.refresh();
    } catch {
      setError("Network error while processing invitation.");
    } finally {
      setActing(null);
    }
  }

  async function switchAccount(): Promise<void> {
    setActing("signout");
    await authClient.signOut();
    router.push(`/sign-in?next=${encodeURIComponent(`/accept-invitation/${id}`)}`);
    router.refresh();
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background p-4">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>

      <Card className="w-full max-w-md">
        <CardHeader className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <Layers className="size-4" />
              </div>
              <span className="text-sm font-semibold tracking-tight">
                ENGRAM
              </span>
            </div>
            <Badge variant="secondary" className="gap-1">
              <MailCheck className="size-3" />
              Invitation
            </Badge>
          </div>
          <div className="space-y-1">
            <CardTitle className="text-xl">Workspace invitation</CardTitle>
            <CardDescription>
              Join a shared Engram workspace to collaborate with your team.
            </CardDescription>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-20 w-full rounded-lg" />
              <Skeleton className="h-10 w-full rounded-lg" />
            </div>
          ) : error ? (
            <Alert variant="destructive">
              <AlertCircle className="size-4" />
              <AlertTitle>Unable to open invitation</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : invitation ? (
            <dl className="space-y-3 rounded-lg border bg-muted/40 p-3.5 text-sm">
              <div className="space-y-0.5">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Workspace
                </dt>
                <dd className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                  <span>{invitation.organizationName}</span>
                  <code className="font-mono text-xs text-muted-foreground">
                    ({invitation.organizationSlug})
                  </code>
                </dd>
              </div>
              <div className="space-y-0.5">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Invited role
                </dt>
                <dd>
                  <Badge variant="outline">{invitation.role}</Badge>
                </dd>
              </div>
              <div className="space-y-0.5">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Invited by
                </dt>
                <dd className="text-xs text-foreground">
                  {invitation.inviterEmail}
                </dd>
              </div>
              <div className="space-y-0.5">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Expires
                </dt>
                <dd className="text-xs text-muted-foreground tabular-nums">
                  {new Date(invitation.expiresAt).toLocaleString()}
                </dd>
              </div>
            </dl>
          ) : null}
        </CardContent>

        <CardFooter className="flex flex-wrap gap-2 border-t pt-4">
          {error ? (
            <>
              <Button
                variant="outline"
                className="flex-1"
                disabled={acting !== null}
                onClick={() => void switchAccount()}
              >
                <LogOut className="size-4" />
                Switch account
              </Button>
              <Link
                href="/dashboard"
                className="inline-flex h-8 flex-1 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
              >
                Back to dashboard
              </Link>
            </>
          ) : invitation ? (
            <>
              <Button
                variant="outline"
                className="flex-1"
                disabled={acting !== null}
                onClick={() => void decide(false)}
              >
                {acting === "reject" ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : null}
                Decline
              </Button>
              <Button
                className="flex-1"
                disabled={acting !== null}
                onClick={() => void decide(true)}
              >
                {acting === "accept" ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Joining…
                  </>
                ) : (
                  "Accept invitation"
                )}
              </Button>
            </>
          ) : null}
        </CardFooter>
      </Card>
    </div>
  );
}
