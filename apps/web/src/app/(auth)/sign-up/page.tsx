import { Suspense } from "react";
import { isSignupsAllowed } from "@/lib/signup-config";
import { SignUpForm } from "./sign-up-form";

export const dynamic = "force-dynamic";

export default function SignUpPage(): React.ReactElement {
  return (
    <Suspense>
      <SignUpForm allowSignups={isSignupsAllowed()} />
    </Suspense>
  );
}
