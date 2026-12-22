/**
 * Determine whether new account sign-ups are enabled.
 * Defaults to `true` when `ALLOW_SIGNUPS` is unset or empty.
 * Disabled when set to `false`, `0`, `no`, or `off` (case-insensitive).
 */
export function isSignupsAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env["ALLOW_SIGNUPS"]?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "false" && raw !== "0" && raw !== "no" && raw !== "off";
}
