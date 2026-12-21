"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { authClient } from "@/lib/auth-client";

const LINKS = [
  { href: "/dashboard", label: "Overview" },
  { href: "/projects", label: "Projects" },
  { href: "/memories", label: "Memories" },
  { href: "/api-keys", label: "API keys" },
  { href: "/settings", label: "Settings" },
] as const;

export function DashboardNav(): React.ReactElement {
  const pathname = usePathname();
  const router = useRouter();

  async function signOut(): Promise<void> {
    await authClient.signOut();
    router.push("/sign-in");
    router.refresh();
  }

  return (
    <aside className="nav">
      <Link className="brand" href="/dashboard">
        ENGRAM
      </Link>
      <nav className="stack" style={{ gap: "0.25rem" }}>
        {LINKS.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            aria-current={pathname === link.href ? "page" : undefined}
          >
            {link.label}
          </Link>
        ))}
      </nav>
      <button className="btn" type="button" onClick={() => void signOut()}>
        Sign out
      </button>
    </aside>
  );
}
