import type { ApprovalRow } from '../db.js';
import type { MergeState } from '../cezar/contract.js';

/** Everything a presenter needs to draw one approval card; pure data, no Discord types. */
export interface CardView {
  title: string;
  projectId: string;
  prNumber: number;
  prUrl: string | null;
  headSha: string | null;
  method: string | null;
  reason: string | null;
  proposedAt: string;
  statusLabel: string;
  statusTone: 'pending' | 'working' | 'success' | 'danger' | 'muted';
  note: string | null;
  buttonsEnabled: boolean;
  decidedBy: string | null;
  cezarUrl: string | null;
}

const CLOSE_NOTES: Record<string, string> = {
  'missing-head-sha': '제안 당시 head SHA가 없는 카드입니다. Discord에서 결정할 수 없으니 Cezar 웹에서 확인하십시오.',
  expired: '승인 유효 시간이 지났습니다. 매니저에게 새 제안을 요청하거나 Cezar 웹에서 확인하십시오.',
  'head-changed': 'PR의 head가 제안 이후 바뀌었습니다. 매니저에게 새 병합 제안을 요청하십시오.',
  'pr-not-open': 'PR이 더 이상 열려 있지 않습니다.',
  'target-mismatch': 'Cezar 원본 카드의 대상이 Discord 카드와 다릅니다. Cezar 웹에서 확인하십시오.',
  'method-not-squash': '팀 정책(Squash and Merge)과 다른 병합 방식입니다. Cezar 웹에서 확인하십시오.',
  'decided-elsewhere': 'Cezar 웹 또는 다른 경로에서 이미 처리되었습니다.',
  vanished: 'Cezar에서 원본 카드를 찾을 수 없습니다. Cezar 웹에서 확인하십시오.',
  'outcome-unknown': '결정 요청의 응답을 받지 못했습니다. 자동 재시도하지 않으며 Cezar 상태를 다시 읽어 갱신합니다.',
  historic: 'Bot이 처음 확인했을 때 이미 처리된 카드입니다.',
};

export function closeNote(reason: string | null): string | null {
  if (!reason) return null;
  return CLOSE_NOTES[reason] ?? null;
}

export function statusOf(row: ApprovalRow): Pick<CardView, 'statusLabel' | 'statusTone'> {
  switch (row.cezarStatus) {
    case 'pending':
      return row.phase === 'claimed'
        ? { statusLabel: `처리 중 (${row.decision === 'reject' ? '거절' : '승인'} 요청)`, statusTone: 'working' }
        : row.phase === 'closed'
          ? { statusLabel: '대기 중 (Discord 결정 불가)', statusTone: 'muted' }
          : { statusLabel: '승인 대기', statusTone: 'pending' };
    case 'running':
      return { statusLabel: '병합 실행 중', statusTone: 'working' };
    case 'done':
      return { statusLabel: '승인됨 · 병합 완료', statusTone: 'success' };
    case 'failed':
      return { statusLabel: '승인됨 · 병합 실패', statusTone: 'danger' };
    case 'rejected':
      return { statusLabel: '거절됨', statusTone: 'muted' };
    case 'unknown':
      return { statusLabel: '상태 확인 중', statusTone: 'working' };
  }
}

export function buildCardView(row: ApprovalRow, cezarPublicUrl: string | undefined): CardView {
  const { statusLabel, statusTone } = statusOf(row);
  return {
    title: row.title ?? `PR #${row.prNumber}`,
    projectId: row.projectId,
    prNumber: row.prNumber,
    prUrl: row.prUrl,
    headSha: row.headSha,
    method: row.method,
    reason: row.reason,
    proposedAt: row.proposedAt,
    statusLabel,
    statusTone,
    note: row.cezarStatus === 'failed' || row.cezarStatus === 'done' ? (row.result ?? closeNote(row.closeReason)) : closeNote(row.closeReason),
    buttonsEnabled: row.phase === 'open' && row.cezarStatus === 'pending',
    decidedBy: row.decidedBy,
    cezarUrl: cezarPublicUrl ?? null,
  };
}

export function summarizeChecks(state: MergeState): string {
  if (state.checksTier === 'none' || state.checks.length === 0) return state.checksReason ? `검사 없음 (${state.checksReason})` : '검사 없음';
  const count = (s: string) => state.checks.filter((c) => c.state === s).length;
  const parts = [`통과 ${count('passing')}`, `실패 ${count('failing')}`, `진행 ${count('pending')}`];
  const unknown = count('unknown');
  if (unknown) parts.push(`미확인 ${unknown}`);
  return parts.join(' · ');
}

const REVIEW_LABEL: Record<MergeState['reviewDecision'], string> = {
  approved: '승인됨',
  'changes-requested': '변경 요청',
  'not-required': 'GitHub 필수 리뷰 없음',
  'review-required': '리뷰 필요',
  unknown: '확인 불가',
};

export function reviewLabel(state: MergeState): string {
  return REVIEW_LABEL[state.reviewDecision];
}
