"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { AlertCircle, Layers, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { authClient } from "@/lib/auth-client";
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

function ConsentForm(): React.ReactElement {
  const params = useSearchParams();
  const clientId = params.get("client_id") ?? "unknown client";
  const scope = params.get("scope") ?? "read write";
  const scopeList = scope.split(/\s+/).filter(Boolean);
  const redirectUri = params.get("redirect_uri");
  const [activeWorkspace, setActiveWorkspace] = useState<{
    name: string;
    slug: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/workspace")
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (data: { workspace?: { name: string; slug: string } } | null) => {
          if (active && data?.workspace) {
            setActiveWorkspace({
              name: data.workspace.name,
              slug: data.workspace.slug,
            });
          }
        },
      )
      .catch(() => {
        // Non-fatal: consent still displays requested client/scopes.
      });
    return () => {
      active = false;
    };
  }, []);

  async function decide(accept: boolean): Promise<void> {
    setPending(true);
    setError(null);
    const { error: err } = await authClient.oauth2.consent({
      accept,
      scope: accept ? scope : undefined,
    });
    setPending(false);
    if (err) {
      setError(err.message || "Consent failed");
    }
    // On success the auth client redirects to `url` from the response.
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
              <ShieldCheck className="size-3" />
              OAuth 2.1 Consent
            </Badge>
          </div>
          <div className="space-y-1">
            <CardTitle className="text-xl">Authorize MCP client</CardTitle>
            <CardDescription>
              Allow this client to access Engram memory for your active
              workspace.
            </CardDescription>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          <dl className="space-y-3 rounded-lg border bg-muted/40 p-3.5 text-sm">
            {activeWorkspace ? (
              <div className="space-y-1">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Active workspace
                </dt>
                <dd className="flex flex-wrap items-center gap-1.5 text-foreground">
                  <span className="font-medium">{activeWorkspace.name}</span>
                  <code className="font-mono text-xs text-muted-foreground">
                    ({activeWorkspace.slug})
                  </code>
                </dd>
              </div>
            ) : null}
            <div className="space-y-1">
              <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Client ID
              </dt>
              <dd className="break-all font-mono text-xs text-foreground">
                {clientId}
              </dd>
            </div>
            {redirectUri ? (
              <div className="space-y-1">
                <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Redirect URI
                </dt>
                <dd className="break-all font-mono text-xs text-foreground">
                  {redirectUri}
                </dd>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Requested scopes
              </dt>
              <dd className="flex flex-wrap gap-1.5">
                {scopeList.map((s) => (
                  <Badge key={s} variant="outline" className="font-mono text-xs">
                    {s}
                  </Badge>
                ))}
              </dd>
            </div>
          </dl>

          <Alert>
            <ShieldAlert className="size-4" />
            <AlertTitle>Workspace access</AlertTitle>
            <AlertDescription>
              Only approve clients you trust. You can revoke access later from
              your client settings.
            </AlertDescription>
          </Alert>

          {error ? (
            <Alert variant="destructive">
              <AlertCircle className="size-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </CardContent>

        <CardFooter className="flex gap-2 border-t pt-4">
          <Button
            className="flex-1"
            variant="outline"
            type="button"
            disabled={pending}
            onClick={() => void decide(false)}
          >
            Deny
          </Button>
          <Button
            className="flex-1"
            type="button"
            disabled={pending}
            onClick={() => void decide(true)}
          >
            {pending ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                Working…
              </>
            ) : (
              "Allow"
            )}
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

export default function ConsentPage(): React.ReactElement {
  return (
    <Suspense>
      <ConsentForm />
    </Suspense>
  );
}
