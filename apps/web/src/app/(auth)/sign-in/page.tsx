import { Suspense } from "react";
import { isSignupsAllowed } from "@/lib/signup-config";
import { SignInForm } from "./sign-in-form";

export const dynamic = "force-dynamic";

export default function SignInPage(): React.ReactElement {
  return (
    <Suspense>
      <SignInForm allowSignups={isSignupsAllowed()} />
    </Suspense>
  );
}
