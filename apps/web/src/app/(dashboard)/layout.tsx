import { redirect } from "next/navigation";
import { EngramError, getWorkspace } from "@engram/core";
import { AppSidebar } from "@/components/app-sidebar";
import { DashboardHeader } from "@/components/dashboard-header";
import { WorkspaceBoundary } from "@/components/workspace-boundary";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { getAppPool } from "@/lib/db";
import { listUserWorkspaces, requireDashboardAuth } from "@/lib/session";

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

  const [{ workspace }, workspaces] = await Promise.all([
    getWorkspace(getAppPool(), authData.authContext),
    listUserWorkspaces(authData.session.user.id),
  ]);

  return (
    <SidebarProvider>
      <AppSidebar
        user={{
          email: authData.session.user.email,
          name: authData.session.user.name,
        }}
        workspace={{
          id: workspace.id,
          externalOrgId: authData.organizationId,
          slug: workspace.slug,
          name: workspace.name,
          plan: workspace.plan,
          role: authData.authContext.role ?? "member",
        }}
        workspaces={workspaces}
      />
      <SidebarInset>
        <DashboardHeader />
        <div className="flex-1 p-4 md:p-6 lg:p-8">
          <WorkspaceBoundary workspaceId={workspace.id}>
            {children}
          </WorkspaceBoundary>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
