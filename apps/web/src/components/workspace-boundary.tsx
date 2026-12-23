"use client";

export function WorkspaceBoundary({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div key={workspaceId} className="mx-auto w-full max-w-6xl">
      {children}
    </div>
  );
}
