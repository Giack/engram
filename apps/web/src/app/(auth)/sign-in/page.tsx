"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useState } from "react";
import { authClient } from "@/lib/auth-client";

function SignInForm(): React.ReactElement {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get("next") || "/dashboard";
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
    router.push(next);
    router.refresh();
  }

  return (
    <div className="auth-wrap">
      <form className="auth-card stack" onSubmit={onSubmit}>
        <div>
          <div className="brand">ENGRAM</div>
          <h1>Sign in</h1>
          <p className="muted">Access your workspace memory dashboard.</p>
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
            autoComplete="current-password"
            minLength={8}
          />
        </div>
        {error ? <p className="error">{error}</p> : null}
        <button className="btn btn-primary" type="submit" disabled={pending}>
          {pending ? "Signing in…" : "Sign in"}
        </button>
        <p className="muted">
          No account? <Link href="/sign-up">Create one</Link>
        </p>
      </form>
    </div>
  );
}

export default function SignInPage(): React.ReactElement {
  return (
    <Suspense>
      <SignInForm />
    </Suspense>
  );
}
