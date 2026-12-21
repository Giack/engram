import { DashboardNav } from "@/components/DashboardNav";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="shell">
      <DashboardNav />
      <main className="main">{children}</main>
    </div>
  );
}
