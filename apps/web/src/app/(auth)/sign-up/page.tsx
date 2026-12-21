"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useState } from "react";
import { authClient } from "@/lib/auth-client";

function hasOauthAuthorizeQuery(params: URLSearchParams): boolean {
  return (
    params.has("sig") ||
    params.has("oauth_query") ||
    params.getAll("ba_param").length > 0
  );
}

function SignUpForm(): React.ReactElement {
  const router = useRouter();
  const params = useSearchParams();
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
    router.push("/dashboard");
    router.refresh();
  }

  const signInHref = oauthFlow ? `/sign-in?${params.toString()}` : "/sign-in";

  return (
    <div className="auth-wrap">
      <form className="auth-card stack" onSubmit={onSubmit}>
        <div>
          <div className="brand">ENGRAM</div>
          <h1>Create account</h1>
          <p className="muted">
            Provisions a Better Auth org linked to an Engram workspace.
          </p>
        </div>
        <div className="field">
          <label htmlFor="name">Name</label>
          <input id="name" name="name" required autoComplete="name" />
        </div>
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" required autoComplete="email" />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            required
            autoComplete="new-password"
            minLength={8}
          />
        </div>
        {error ? <p className="error">{error}</p> : null}
        <button className="btn btn-primary" type="submit" disabled={pending}>
          {pending ? "Creating…" : "Sign up"}
        </button>
        <p className="muted">
          Already have an account? <Link href={signInHref}>Sign in</Link>
        </p>
      </form>
    </div>
  );
}

export default function SignUpPage(): React.ReactElement {
  return (
    <Suspense>
      <SignUpForm />
    </Suspense>
  );
}
