import { z } from 'zod';

/**
 * Cezar 0.20.0 shapes read by the monitoring feature (dist/contract/runs.d.ts,
 * projects.d.ts, the `/workspace/runs-index` handler and the slim `run` SSE frame).
 * Deliberately lenient: only the fields this module displays are declared, every
 * one optional except identity/status, and unknown keys are stripped — so a
 * local filesystem path (`root`, `worktreePath`) can never be carried along.
 * `status` stays a string: a status added by a later Cezar must not break parsing.
 */

export const RUN_STATUSES = ['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const optStr = z.string().optional().catch(undefined);
const optNum = z.number().optional().catch(undefined);

export const diffStatSchema = z.object({ adds: z.number(), dels: z.number(), files: z.number() });

export const prRefSchema = z.object({ number: z.number().int(), url: optStr, origin: optStr, at: optStr });

export const projectSchema = z.object({
  id: z.string(),
  name: optStr,
  status: optStr,
  repoUrl: optStr,
  branch: optStr,
  forge: optStr,
});
export const projectsResponseSchema = z.object({ projects: z.array(projectSchema) });
export type Project = z.infer<typeof projectSchema>;

export const runIndexEntrySchema = z.object({
  projectId: z.string(),
  id: z.string(),
  title: optStr,
  titleSummary: optStr,
  status: z.string(),
  createdAt: z.string(),
  startedAt: optStr,
  finishedAt: optStr,
  lastActivityAt: optStr,
  archived: z.boolean().optional().catch(undefined),
  workflow: optStr,
  branch: optStr,
  diffStat: diffStatSchema.optional().catch(undefined),
  prNumber: optNum,
  prRefs: z.array(prRefSchema).optional().catch(undefined),
  costUsd: optNum,
});
export const runsIndexResponseSchema = z.object({
  runs: z.array(runIndexEntrySchema),
  truncated: z.unknown().optional(),
  perProjectLimit: optNum,
});
export type RunIndexEntry = z.infer<typeof runIndexEntrySchema>;

const attentionSchema = z.object({
  requestId: optStr,
  askedAt: optStr,
  questions: z
    .array(z.object({ question: z.string(), options: z.array(z.object({ label: z.string(), description: optStr })).optional().catch(undefined) }))
    .catch([]),
});

/** `GET /p/:p/runs/:id` (bare record) and the slim `run` SSE frame (record + `project`). */
export const runRecordSchema = z.object({
  id: z.string(),
  project: optStr,
  title: optStr,
  titleSummary: optStr,
  status: z.string(),
  runner: optStr,
  workflow: optStr,
  branch: optStr,
  baseBranch: optStr,
  archived: z.boolean().optional().catch(undefined),
  diffStat: diffStatSchema.optional().catch(undefined),
  error: optStr,
  attentionRequest: attentionSchema.optional().catch(undefined),
  autoResumeAt: optStr,
  autoResumeReason: optStr,
  usageLimitHolds: z.array(z.object({ account: z.string(), until: z.string() })).optional().catch(undefined),
  completionReason: optStr,
  activity: optStr,
  pullRequestUrl: optStr,
  referencedPullRequestUrl: optStr,
  prNumber: optNum,
  prRefs: z.array(prRefSchema).optional().catch(undefined),
  tokensUsed: optNum,
  costUsd: optNum,
  createdAt: optStr,
  startedAt: optStr,
  finishedAt: optStr,
  waitingSince: optStr,
  lastActivityAt: optStr,
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export const cancelResponseSchema = z.object({ cancelled: z.boolean() });
export const continueResponseSchema = z.object({ continued: z.boolean().optional() });
