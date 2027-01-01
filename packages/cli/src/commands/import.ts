import {
  applyImportViaDb,
  applyImportViaMcp,
  formatAgentDryRun,
  planAgentImport,
  validateAgentImportPlan,
  type AdapterOption,
  type ImportApplyResult,
} from "@engram/core";
import { openLocalStorage } from "../storage/local.js";

export interface ImportCommandOptions {
  source: string;
  from?: AdapterOption;
  projectSlug?: string;
  projectName?: string;
  dryRun?: boolean;
  skipUserLessons?: boolean;
  dataDir?: string;
  url?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export interface ImportCommandResult {
  dryRunOutput?: string;
  applyResult?: ImportApplyResult;
  valid: boolean;
}

export async function runImport(
  opts: ImportCommandOptions,
): Promise<ImportCommandResult> {
  const plan = planAgentImport(opts.from ?? "auto", {
    source: opts.source,
    projectSlug: opts.projectSlug,
    projectName: opts.projectName,
  });
  const issues = validateAgentImportPlan(plan);

  if (opts.dryRun) {
    return {
      dryRunOutput: formatAgentDryRun(plan, {
        skipUserLessons: opts.skipUserLessons,
      }),
      valid: issues.length === 0,
    };
  }

  if (issues.length > 0) {
    return {
      dryRunOutput: formatAgentDryRun(plan, {
        skipUserLessons: opts.skipUserLessons,
      }),
      valid: false,
    };
  }

  if (opts.url) {
    if (!opts.apiKey) {
      throw new Error("ENGRAM_API_KEY (or --api-key) is required for remote import");
    }
    const applyResult = await applyImportViaMcp(
      {
        url: opts.url,
        apiKey: opts.apiKey,
        skipUserLessons: opts.skipUserLessons,
        fetchImpl: opts.fetchImpl,
      },
      plan,
    );
    return { applyResult, valid: true };
  }

  const local = await openLocalStorage({ dataDir: opts.dataDir });
  try {
    const applyResult = await applyImportViaDb(local.pool, local.auth, plan, {
      skipUserLessons: opts.skipUserLessons,
    });
    return { applyResult, valid: true };
  } finally {
    await local.close();
  }
}
