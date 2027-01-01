import { legacyContextImport } from "@engram/core";

export const {
  SOURCE_AGENT,
  PROJECT_CONTENT_MAX,
  LESSON_CONTENT_MAX,
  TITLE_MAX,
  TITLE_MIN,
  toKebabSlug,
  mapHeadingToLogicalKey,
  splitH2Sections,
  chunkContent,
  expandChunkedRecords,
  parseProfileLessons,
  parseInboxEntries,
  discoverContextTree,
  planImport,
  validateImportPlan,
  formatDryRun,
  applyImport,
} = legacyContextImport;

export type MdSection = legacyContextImport.MdSection;
export type PlannedProject = legacyContextImport.PlannedProject;
export type PlannedProjectContext = legacyContextImport.PlannedProjectContext;
export type PlannedLesson = legacyContextImport.PlannedLesson;
export type ImportPlan = legacyContextImport.ImportPlan;
export type ValidationIssue = legacyContextImport.ValidationIssue;
export type ApplyResult = legacyContextImport.ApplyResult;
