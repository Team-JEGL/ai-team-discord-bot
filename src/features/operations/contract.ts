/**
 * The official Cezar 0.20.0 routes the operations modules read (GET only).
 * Mirrors `@open-mercato/cezar/dist/contract/{host,runs,projects,managers}.d.ts`;
 * objects strip unknown keys so additive fields do not break parsing, and every
 * field this bot does not strictly need is optional.
 */
import { z } from 'zod';

/** `GET /workspace/host-usage`. */
export const hostUsageSchema = z.object({
  sampledAt: z.string(),
  cpuCount: z.number().int().positive(),
  memTotalBytes: z.number().nonnegative(),
  memUsedBytes: z.number().nonnegative(),
  memAvailableBytes: z.number().nonnegative().optional(),
  swapTotalBytes: z.number().nonnegative(),
  swapUsedBytes: z.number().nonnegative(),
  loadAvg: z.object({ one: z.number(), five: z.number(), fifteen: z.number() }).optional(),
});
export type HostUsage = z.infer<typeof hostUsageSchema>;

/** `GET /providers/status` (slow: probes each CLI). */
export const providersStatusSchema = z.object({
  providers: z.array(
    z.object({
      provider: z.string().min(1),
      status: z.string().min(1),
      enabled: z.boolean().optional(),
      hint: z.string().optional(),
    }),
  ),
});
export type ProviderStatus = z.infer<typeof providersStatusSchema>['providers'][number];

export const runStatusSchema = z.enum(['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled']);
export type RunStatus = z.infer<typeof runStatusSchema>;

const prRefSchema = z.object({
  number: z.number().int(),
  url: z.string().optional(),
  origin: z.string(),
  at: z.string(),
});

/** One row of `GET /workspace/runs-index` (no runner, no usage-limit fields). */
export const runIndexEntrySchema = z.object({
  projectId: z.string(),
  id: z.string(),
  title: z.string().optional(),
  titleSummary: z.string().optional(),
  status: runStatusSchema,
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  lastActivityAt: z.string().optional(),
  archived: z.boolean().optional(),
  awaitingAnswerSince: z.string().optional(),
  prRefs: z.array(prRefSchema).optional(),
});
export type RunIndexEntry = z.infer<typeof runIndexEntrySchema>;

export const runsIndexSchema = z.object({ runs: z.array(runIndexEntrySchema) });

/** The fields of a full run record (`GET /p/:projectId/runs/:id`) the operations modules use. */
export const runRecordSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  titleSummary: z.string().optional(),
  runner: z.string().optional(),
  status: runStatusSchema,
  error: z.string().optional(),
  attentionRequest: z
    .object({
      requestId: z.string(),
      askedAt: z.string(),
      questions: z.array(z.object({ question: z.string() })),
    })
    .optional(),
  autoResumeAt: z.string().optional(),
  autoResumeReason: z.string().optional(),
  usageLimitHolds: z.array(z.object({ account: z.string(), until: z.string() })).optional(),
  liveUsage: z
    .object({
      limits: z.array(z.object({ window: z.string(), utilization: z.number(), resetsAt: z.string() })).optional(),
      at: z.string().optional(),
    })
    .optional(),
});
export type RunRecord = z.infer<typeof runRecordSchema>;

/** `GET /projects`. */
export const projectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string().optional(), status: z.string().optional() })),
});

/** An assistant message of `GET /workspace/managers/:id/messages` — only `resumeAt` matters here. */
export const managerMessagesLooseSchema = z.object({
  messages: z.array(z.object({ seq: z.number(), at: z.string(), kind: z.string(), resumeAt: z.string().optional() })),
  hasMore: z.boolean(),
});

/** The text every metric the official API does not expose is labelled with. */
export const NOT_EXPOSED = '확인 불가 (Cezar 0.20.0 API 미제공)';

export const runPath = (projectId: string, runId: string) => `/p/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`;

/** A run's display title. */
export function runTitle(r: { title?: string | undefined; titleSummary?: string | undefined; id: string }): string {
  return (r.titleSummary || r.title || r.id.slice(0, 8)).replace(/\s+/g, ' ').trim();
}
