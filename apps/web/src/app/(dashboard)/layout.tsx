import { redirect } from "next/navigation";
import { EngramError, getWorkspace } from "@engram/core";
import { AppSidebar } from "@/components/app-sidebar";
import { DashboardHeader } from "@/components/dashboard-header";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { getAppPool } from "@/lib/db";
import { requireDashboardAuth } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.ReactElement> {
  let authData: Awaited<ReturnType<typeof requireDashboardAuth>>;
  try {
    authData = await requireDashboardAuth();
  } catch (err) {
    if (err instanceof EngramError && err.status === 401) {
      redirect("/sign-in");
    }
    throw err;
  }

  const { workspace } = await getWorkspace(getAppPool(), authData.authContext);

  return (
    <SidebarProvider>
      <AppSidebar
        user={{
          email: authData.session.user.email,
          name: authData.session.user.name,
        }}
        workspace={{
          slug: workspace.slug,
          name: workspace.name,
          plan: workspace.plan,
        }}
      />
      <SidebarInset>
        <DashboardHeader />
        <div className="flex-1 p-4 md:p-6 lg:p-8">
          <div className="mx-auto w-full max-w-6xl">{children}</div>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
