/**
 * Validate relative redirect destinations (`?next=...`) to prevent open redirects.
 * Only permits same-origin paths starting with a single `/`.
 */
export function safeNextPath(
  raw: string | null | undefined,
  fallback = "/dashboard",
): string {
  if (!raw || typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  return trimmed;
}
