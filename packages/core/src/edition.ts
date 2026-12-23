import { z } from "zod";
import { EngramError } from "./types.js";

export const EditionSchema = z.enum(["selfhosted", "cloud"]);
export type Edition = z.infer<typeof EditionSchema>;

/**
 * Resolve runtime edition from `ENGRAM_EDITION`.
 * Defaults to `"selfhosted"` so OSS deployments have zero cloud restrictions.
 */
export function resolveEdition(
  env: NodeJS.ProcessEnv = process.env,
): Edition {
  const raw = env["ENGRAM_EDITION"]?.trim().toLowerCase();
  if (!raw) return "selfhosted";
  if (raw === "selfhosted" || raw === "cloud") return raw;
  throw new EngramError(
    "misconfigured",
    `Invalid ENGRAM_EDITION "${raw}" (expected "selfhosted" or "cloud")`,
    500,
  );
}

export function isCloudEdition(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveEdition(env) === "cloud";
}
