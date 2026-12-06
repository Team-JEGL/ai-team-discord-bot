/**
 * The Cezar 0.20.0 routes the communication feature reads and writes, as zod schemas.
 *
 * Mirrors `@open-mercato/cezar/dist/contract/managers.d.ts` (managerMessageSchema,
 * managerAskSchema, managerSnapshotSchema, managerSummarySchema, managerSendResponseSchema)
 * and `contract/runs.d.ts` (attentionRequest, messageInputSchema). Objects strip unknown
 * keys and only what the bot uses is required, so additive server fields never break parsing.
 */
import { z } from 'zod';

export const askOptionSchema = z.object({ label: z.string(), description: z.string().optional() });

/** One question of a manager `CEZ:ASK` card (managerAskSchema). */
export const managerAskQuestionSchema = z.object({
  id: z.string().optional(),
  header: z.string(),
  question: z.string(),
  multiSelect: z.boolean().optional(),
  options: z.array(askOptionSchema),
});
export const managerAskSchema = z.object({ questions: z.array(managerAskQuestionSchema) });
export type ManagerAsk = z.infer<typeof managerAskSchema>;

/** A chat message, loosely: the kinds the bot does not read (`action`, `notice`, …) keep only the common keys. */
export const chatMessageSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int(),
  at: z.string(),
  kind: z.string(),
  text: z.string().optional(),
  turn: z.enum(['chat', 'job', 'watch']).optional(),
  jobName: z.string().optional(),
  streaming: z.boolean().optional(),
  important: z.boolean().optional(),
  headline: z.string().optional(),
  ask: managerAskSchema.optional(),
  askAnswer: z.string().optional(),
  stopped: z.boolean().optional(),
  error: z.string().optional(),
  resumeAt: z.string().optional(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const chatPageSchema = z.object({ messages: z.array(chatMessageSchema), hasMore: z.boolean() });
export type ChatPage = z.infer<typeof chatPageSchema>;

/** `event: manager-message` frame. */
export const managerMessageFrameSchema = z.object({ managerId: z.string(), message: chatMessageSchema });

/** `POST /workspace/managers/:id/messages` → managerSendResponseSchema. */
export const sendResponseSchema = z.object({ ok: z.literal(true) });
export const okSchema = z.object({ ok: z.literal(true) });

export const managerRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['idle', 'working', 'error']).optional(),
  pendingActions: z.number().optional(),
  pendingQuestions: z.number().optional(),
  lastActivityAt: z.string().optional(),
  nextCheckAt: z.string().optional(),
  headline: z.string().optional(),
});
export const managersSchema = z.object({ managers: z.array(managerRowSchema) });

/** `GET /workspace/managers/:id/snapshot` → managerSnapshotSchema. */
export const snapshotSchema = z.object({
  generatedAt: z.string(),
  projects: z.array(
    z.object({
      projectId: z.string(),
      name: z.string(),
      available: z.boolean(),
      prsUnavailable: z.string().optional(),
      tasks: z.array(
        z.object({
          runId: z.string(),
          title: z.string(),
          status: z.string(),
          workflow: z.string(),
          branch: z.string().optional(),
          parentRunId: z.string().optional(),
          childCount: z.number(),
          lastActivityAt: z.string().optional(),
        }),
      ),
      prs: z.array(
        z.object({
          number: z.number(),
          title: z.string(),
          url: z.string().optional(),
          draft: z.boolean().optional(),
          status: z.string().optional(),
        }),
      ),
    }),
  ),
  attention: z.array(z.object({ key: z.string(), kind: z.string(), projectId: z.string(), title: z.string(), runId: z.string().optional() })),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const runStatusSchema = z.enum(['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled']);

/** A task's ask card (runs.d.ts `attentionRequest`): no header and no multi-select in 0.20.0. */
export const attentionRequestSchema = z.object({
  requestId: z.string().min(1),
  askedAt: z.string(),
  questions: z.array(z.object({ question: z.string(), options: z.array(askOptionSchema).optional() })),
});
export type AttentionRequest = z.infer<typeof attentionRequestSchema>;

/** The slice of a run record the questions feature reads (`GET /p/:p/runs/:id`, SSE `run`). */
export const runSchema = z.object({
  id: z.string().min(1),
  status: runStatusSchema,
  title: z.string().optional(),
  titleSummary: z.string().optional(),
  attentionRequest: attentionRequestSchema.optional(),
});
export type RunRecord = z.infer<typeof runSchema>;

/** SSE `run` frame: the run record plus its `project`. */
export const runFrameSchema = runSchema.extend({ project: z.string().optional(), projectId: z.string().optional() });

export const runsIndexSchema = z.object({
  runs: z.array(z.object({ projectId: z.string(), id: z.string(), status: runStatusSchema, title: z.string().optional(), titleSummary: z.string().optional() })),
});

/** `POST /p/:p/runs/:id/messages` answers `{delivered}`, `{queued}` or `{deferred}`; `/continue` answers a run. */
export const runMessageResponseSchema = z.object({ delivered: z.boolean().optional(), queued: z.boolean().optional(), deferred: z.boolean().optional() });
export const runContinueResponseSchema = z.object({}).passthrough();
