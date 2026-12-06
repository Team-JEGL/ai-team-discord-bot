/**
 * The subset of the official Cezar 0.20.0 HTTP contract this bot consumes.
 *
 * Mirrors `@open-mercato/cezar/dist/contract/managers.d.ts` and
 * `contract/github.d.ts` (v0.20.0). Objects strip unknown keys, so additive
 * fields from later versions (BACKWARD_COMPATIBILITY.md §2) do not break parsing.
 * Only `merge-pr` action cards are modelled in detail — every other action type
 * is recognised and deliberately ignored.
 */
import { z } from 'zod';

export const CEZAR_CONTRACT_VERSION = '0.20.0';

export const healthSchema = z.object({
  version: z.string(),
});
export type Health = z.infer<typeof healthSchema>;

export const managerActionStatusSchema = z.enum(['pending', 'running', 'done', 'failed', 'rejected']);
export type ManagerActionStatus = z.infer<typeof managerActionStatusSchema>;

export const mergePrActionSchema = z.object({
  type: z.literal('merge-pr'),
  projectId: z.string().min(1),
  number: z.number().int().positive(),
  title: z.string().optional(),
  method: z.enum(['merge', 'rebase', 'squash']).optional(),
  headSha: z.string().optional(),
});
export type MergePrAction = z.infer<typeof mergePrActionSchema>;

/** A manager chat message of kind `action` whose action is `merge-pr`. */
export const mergePrCardSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int(),
  at: z.string(),
  kind: z.literal('action'),
  action: mergePrActionSchema,
  reason: z.string().optional(),
  status: managerActionStatusSchema,
  result: z.string().optional(),
});
export type MergePrCard = z.infer<typeof mergePrCardSchema>;

/** Every message has these; the rest depends on `kind` and is read lazily. */
export const anyManagerMessageSchema = z
  .object({ id: z.string(), seq: z.number().int(), at: z.string(), kind: z.string() })
  .passthrough();

export const managerMessagesResponseSchema = z.object({
  messages: z.array(anyManagerMessageSchema),
  hasMore: z.boolean(),
});

export const managerSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  pendingActions: z.number().int().nonnegative().optional(),
  pendingQuestions: z.number().int().nonnegative().optional(),
});
export type ManagerSummary = z.infer<typeof managerSummarySchema>;

export const managersResponseSchema = z.object({
  managers: z.array(managerSummarySchema),
});

export const okResponseSchema = z.object({ ok: z.literal(true) });

export const mergeStateSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  headRef: z.string(),
  baseRef: z.string(),
  headSha: z.string(),
  mergeable: z.enum(['mergeable', 'conflicting', 'unknown']),
  reviewDecision: z.enum(['approved', 'changes-requested', 'not-required', 'review-required', 'unknown']),
  checks: z.array(
    z.object({
      name: z.string(),
      state: z.enum(['passing', 'failing', 'pending', 'unknown']),
      required: z.boolean().nullable(),
      url: z.string().optional(),
    }),
  ),
  checksTier: z.enum(['aggregate', 'detailed', 'none']),
  checksReason: z.string().optional(),
  methods: z.array(z.enum(['merge', 'rebase', 'squash'])),
  defaultMethod: z.enum(['merge', 'rebase', 'squash']).nullable(),
  eligibility: z.enum(['ready', 'pending', 'blocked', 'terminal', 'unauthorized', 'unknown']),
  blockers: z.array(z.object({ code: z.string(), message: z.string() })),
  canMerge: z.boolean(),
  canOverride: z.boolean(),
});
export type MergeState = z.infer<typeof mergeStateSchema>;

/** `GET /api/v1/p/:projectId/github/prs/:n/merge-state` — 200 either way (contract/github.d.ts `githubPrMergeStateResponseSchema`). */
export const mergeStateResponseSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), mergeState: mergeStateSchema }),
  z.object({ available: z.literal(false), reason: z.string() }),
]);

/** `event: manager-message` on `GET /api/v1/workspace/events`. */
export const managerMessageEventSchema = z.object({
  managerId: z.string(),
  message: anyManagerMessageSchema,
});

/** `event: manager-change` on the same stream. */
export const managerChangeEventSchema = z.object({
  id: z.string(),
  manager: managerSummarySchema.partial({ name: true }).passthrough(),
});

/** Narrow any manager message to a merge-pr card, or `undefined` for anything else. */
export function asMergePrCard(message: unknown): MergePrCard | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const m = message as { kind?: unknown; action?: { type?: unknown } };
  if (m.kind !== 'action' || m.action?.type !== 'merge-pr') return undefined;
  const parsed = mergePrCardSchema.safeParse(message);
  return parsed.success ? parsed.data : undefined;
}
