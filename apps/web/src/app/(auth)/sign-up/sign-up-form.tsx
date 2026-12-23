"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, useState } from "react";
import { AlertCircle, Layers, Loader2, ShieldCheck } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import { safeNextPath } from "@/lib/safe-redirect";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function hasOauthAuthorizeQuery(params: URLSearchParams): boolean {
  return (
    params.has("sig") ||
    params.has("oauth_query") ||
    params.getAll("ba_param").length > 0
  );
}

export function SignUpForm({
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
    const name = String(fd.get("name") ?? "");
    const email = String(fd.get("email") ?? "");
    const password = String(fd.get("password") ?? "");
    const { error: err } = await authClient.signUp.email({
      name,
      email,
      password,
    });
    setPending(false);
    if (err) {
      setError(err.message || "Sign-up failed");
      return;
    }
    if (oauthFlow) {
      router.refresh();
      return;
    }
    router.push(next);
    router.refresh();
  }

  const signInHref = oauthFlow
    ? `/sign-in?${params.toString()}`
    : params.get("next")
      ? `/sign-in?next=${encodeURIComponent(next)}`
      : "/sign-in";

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
            <CardTitle className="text-xl">Create account</CardTitle>
            <CardDescription>
              {allowSignups
                ? "Provisions a Better Auth org linked to an Engram workspace."
                : "New account registration is disabled on this instance."}
            </CardDescription>
          </div>
        </CardHeader>

        {allowSignups ? (
          <form onSubmit={onSubmit}>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="name">Name</Label>
                <Input
                  id="name"
                  name="name"
                  required
                  autoComplete="name"
                  placeholder="Jane Doe"
                />
              </div>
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
                  autoComplete="new-password"
                  minLength={8}
                  placeholder="Minimum 8 characters"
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
                    Creating…
                  </>
                ) : (
                  "Sign up"
                )}
              </Button>
            </CardContent>
          </form>
        ) : (
          <CardContent className="space-y-4">
            <Alert>
              <AlertCircle className="size-4" />
              <AlertTitle>Sign-ups disabled</AlertTitle>
              <AlertDescription>
                Registration is disabled by the instance administrator (
                <code className="font-mono text-xs">ALLOW_SIGNUPS=false</code>).
                Sign in with an existing account or contact your administrator.
              </AlertDescription>
            </Alert>
            <Link
              href={signInHref}
              className="inline-flex h-9 w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90"
            >
              Back to sign in
            </Link>
          </CardContent>
        )}

        <CardFooter className="justify-center border-t pt-4">
          <p className="text-xs text-muted-foreground">
            Already have an account?{" "}
            <Link
              className="font-medium text-foreground underline-offset-4 hover:underline"
              href={signInHref}
            >
              Sign in
            </Link>
          </p>
        </CardFooter>
      </Card>
    </div>
  );
}
