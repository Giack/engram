export type AdapterName =
  | "claude-code"
  | "codex"
  | "grok-build"
  | "cursor"
  | "markdown";

export type AdapterOption = AdapterName | "auto";

export const ADAPTER_NAMES: readonly AdapterName[] = [
  "claude-code",
  "codex",
  "grok-build",
  "cursor",
  "markdown",
];

export interface PlannedProject {
  slug: string;
  name: string;
}

export interface PlannedProjectContext {
  project_slug: string;
  key: string;
  title: string;
  content: string;
  tags: string[];
  source_path: string;
}

export interface PlannedLesson {
  title: string;
  content: string;
  tags: string[];
  source_path: string;
  pinned?: boolean;
}

export interface AgentImportPlan {
  adapter: AdapterName;
  sourceAgent: string;
  projects: PlannedProject[];
  projectContexts: PlannedProjectContext[];
  workspaceLessons: PlannedLesson[];
  userLessons: PlannedLesson[];
}

export interface PlanOptions {
  source: string;
  projectSlug?: string;
  projectName?: string;
}

export interface AgentImporterAdapter {
  readonly name: AdapterName;
  readonly sourceAgent: string;
  plan(opts: PlanOptions): AgentImportPlan;
}

export interface ImportApplyResult {
  projectsEnsured: string[];
  context: Array<{
    key: string;
    project_slug: string;
    created: boolean;
    revised: boolean;
  }>;
  workspaceLessons: Array<{ title: string; deduped: boolean }>;
  userLessons: Array<{ title: string; deduped: boolean }>;
  skippedUserLessons: number;
}

export interface ImportValidationIssue {
  kind: "project" | "project_context" | "workspace_lesson" | "user_lesson";
  index: number;
  message: string;
}
