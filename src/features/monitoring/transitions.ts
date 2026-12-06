import type { RunRecord } from './contract.js';
import { isUsageLimitWait } from './format.js';

export type TransitionKind = 'created' | 'started' | 'resumed' | 'waiting' | 'limit-wait' | 'cancelled' | 'completed' | 'failed' | 'runner';
export type TransitionChannel = 'tasks' | 'completed' | 'errors';

export interface Transition {
  kind: TransitionKind;
  channel: TransitionChannel;
  from: string | null;
  to: string;
}

const CHANNEL: Record<TransitionKind, TransitionChannel> = {
  created: 'tasks',
  started: 'tasks',
  resumed: 'tasks',
  waiting: 'tasks',
  'limit-wait': 'tasks',
  cancelled: 'tasks',
  runner: 'tasks',
  completed: 'completed',
  failed: 'errors',
};

function t(kind: TransitionKind, from: string | null, to: string): Transition {
  return { kind, channel: CHANNEL[kind], from, to };
}

/** The notification a run reaching `to` from `from` deserves (null: not important). */
function statusTransition(from: string | null, to: string, run: Pick<RunRecord, 'autoResumeReason' | 'usageLimitHolds'>): Transition | null {
  switch (to) {
    case 'running':
      if (from === null) return null;
      return from === 'queued' ? t('started', from, to) : t('resumed', from, to);
    case 'waiting':
      return t(isUsageLimitWait(run) ? 'limit-wait' : 'waiting', from, to);
    case 'cancelled':
      return t('cancelled', from, to);
    case 'done':
    case 'review':
      // review → done is the same piece of work finishing review; it was announced already.
      if (from === 'review' || from === 'done') return null;
      return t('completed', from, to);
    case 'failed':
      return t('failed', from, to);
    default:
      return null;
  }
}

/**
 * Pure transition table. `prev` is the persisted last-known state (undefined: never
 * seen). A run first seen after seeding is announced as created, plus its status
 * if that is already important (e.g. it was created and failed between frames).
 * Same status → nothing (duplicate frames, progress-only frames).
 */
export function detectTransitions(
  prev: { status: string; runner: string | null } | undefined,
  next: Pick<RunRecord, 'status' | 'runner' | 'autoResumeReason' | 'usageLimitHolds'>,
): Transition[] {
  const out: Transition[] = [];
  if (!prev) {
    out.push(t('created', null, next.status));
    if (next.status !== 'queued' && next.status !== 'running') {
      const s = statusTransition(null, next.status, next);
      if (s) out.push(s);
    }
    return out;
  }
  if (prev.status !== next.status) {
    const s = statusTransition(prev.status, next.status, next);
    if (s) out.push(s);
  }
  if (prev.runner && next.runner && prev.runner !== next.runner) out.push(t('runner', prev.runner, next.runner));
  return out;
}
