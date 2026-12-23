"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, useState } from "react";
import { AlertCircle, Layers, Loader2, ShieldCheck } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import { safeNextPath } from "@/lib/safe-redirect";
import { ThemeToggle } from "@/components/theme-toggle";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Better Auth OAuth signed authorize query (must stay on the page URL). */
function hasOauthAuthorizeQuery(params: URLSearchParams): boolean {
  return (
    params.has("sig") ||
    params.has("oauth_query") ||
    params.getAll("ba_param").length > 0
  );
}

export function SignInForm({
  allowSignups,
}: {
  allowSignups: boolean;
}): React.ReactElement {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const oauthFlow = hasOauthAuthorizeQuery(params);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setPending(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    const email = String(fd.get("email") ?? "");
    const password = String(fd.get("password") ?? "");
    const { error: err } = await authClient.signIn.email({ email, password });
    setPending(false);
    if (err) {
      setError(err.message || "Sign-in failed");
      return;
    }
    // OAuth AS: oauthProviderClient attaches oauth_query; the server resumes
    // authorize and the fetch plugin redirects to consent / client.
    if (oauthFlow) {
      router.refresh();
      return;
    }
    router.push(next);
    router.refresh();
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background p-4">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>

      <Card className="w-full max-w-sm">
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
            {oauthFlow ? (
              <Badge variant="secondary" className="gap-1">
                <ShieldCheck className="size-3" />
                OAuth 2.1
              </Badge>
            ) : null}
          </div>
          <div className="space-y-1">
            <CardTitle className="text-xl">Sign in</CardTitle>
            <CardDescription>
              {oauthFlow
                ? "Sign in to authorize an MCP client."
                : "Access your workspace memory dashboard."}
            </CardDescription>
          </div>
        </CardHeader>

        <form onSubmit={onSubmit}>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                name="email"
                type="email"
                required
                autoComplete="email"
                placeholder="you@company.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                name="password"
                type="password"
                required
                autoComplete="current-password"
                minLength={8}
                placeholder="••••••••"
              />
            </div>
            {error ? (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <Button className="w-full" type="submit" disabled={pending}>
              {pending ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Signing in…
                </>
              ) : (
                "Sign in"
              )}
            </Button>
          </CardContent>
        </form>

        {allowSignups ? (
          <CardFooter className="justify-center border-t pt-4">
            <p className="text-xs text-muted-foreground">
              No account?{" "}
              <Link
                className="font-medium text-foreground underline-offset-4 hover:underline"
                href={
                  oauthFlow
                    ? `/sign-up?${params.toString()}`
                    : params.get("next")
                      ? `/sign-up?next=${encodeURIComponent(next)}`
                      : "/sign-up"
                }
              >
                Create one
              </Link>
            </p>
          </CardFooter>
        ) : null}
      </Card>
    </div>
  );
}
