import type { APIEmbed, APIEmbedField } from 'discord.js';
import type { Project, RunRecord } from './contract.js';
import { age, cezarTaskLink, clean, diffStatText, isUsageLimitWait, prLinks, runTitle, shortId, statusLabel, when } from './format.js';
import type { Transition } from './transitions.js';

const COLOR = { info: 0x3498db, attention: 0xf1c40f, success: 0x2ecc71, danger: 0xe74c3c, muted: 0x95a5a6 } as const;

const COMPLETION_LABEL: Record<string, string> = {
  pr_opened: 'PR 생성',
  accepted: '승인됨',
  completed: '완료',
  no_changes: '변경 없음',
  unknown: '알 수 없음',
};

function field(name: string, value: string | undefined, inline = true): APIEmbedField | undefined {
  if (!value) return undefined;
  return { name, value: value.slice(0, 1024), inline };
}

function compact<T>(xs: Array<T | undefined>): T[] {
  return xs.filter((x): x is T => x !== undefined);
}

function projectName(projectId: string, project: Project | undefined): string {
  return clean(project?.name ?? projectId, 80) || projectId;
}

function limitWaitText(r: RunRecord): string {
  const parts: string[] = [];
  if (r.autoResumeAt) parts.push(`자동 재개 예정 ${when(r.autoResumeAt)}`);
  for (const h of (r.usageLimitHolds ?? []).slice(0, 3)) parts.push(`계정 ${clean(h.account, 40)} 해제 ${when(h.until)}`);
  return parts.length ? parts.join('\n') : '재개 시각 확인 불가';
}

function attentionText(r: RunRecord): string | undefined {
  const qs = r.attentionRequest?.questions ?? [];
  if (qs.length === 0) return undefined;
  const first = clean(qs[0]?.question, 300);
  return qs.length > 1 ? `${first}\n(외 ${qs.length - 1}개 질문)` : first;
}

export interface RenderContext {
  projectId: string;
  project: Project | undefined;
  publicUrl: string | undefined;
}

function linksField(r: RunRecord, c: RenderContext): APIEmbedField[] {
  const prs = prLinks(r, c.project?.repoUrl);
  const web = cezarTaskLink(c.publicUrl, c.projectId, r.id);
  return compact([field('PR', prs.length ? prs.join('\n') : undefined, false), field('Cezar', web, false)]);
}

/** A lifecycle notification for #tasks / #completed / #errors. */
export function renderTransition(tr: Transition, r: RunRecord, c: RenderContext): APIEmbed {
  const title = runTitle(r);
  const base = compact([field('프로젝트', projectName(c.projectId, c.project)), field('ID', `\`${shortId(r.id)}\``), field('에이전트', r.runner ? clean(r.runner, 40) : undefined)]);
  switch (tr.kind) {
    case 'created':
      return { title: clean(`🆕 새 작업: ${title}`, 250), color: COLOR.info, fields: [...base, field('상태', statusLabel(tr.to))!] };
    case 'started':
      return { title: clean(`▶️ 작업 시작: ${title}`, 250), color: COLOR.info, fields: base };
    case 'resumed':
      return { title: clean(`🔁 작업 재개: ${title}`, 250), color: COLOR.info, fields: [...base, field('이전 상태', statusLabel(tr.from ?? '?'))!] };
    case 'runner':
      return { title: clean(`🤖 에이전트 할당: ${title}`, 250), color: COLOR.info, fields: [...base, field('변경', clean(`${tr.from ?? '?'} → ${tr.to}`, 100))!] };
    case 'limit-wait':
      return { title: clean(`⏸️ 토큰 제한 대기: ${title}`, 250), color: COLOR.attention, description: limitWaitText(r), fields: base };
    case 'waiting': {
      const q = attentionText(r);
      return {
        title: clean(`❓ 확인 필요: ${title}`, 250),
        color: COLOR.attention,
        description: q ? `질문/답변은 #questions 채널에서 처리합니다.\n> ${q}` : '사용자 조치가 필요합니다. 자세한 내용은 /task 또는 Cezar 웹에서 확인하십시오.',
        fields: [...base, ...linksField(r, c)],
      };
    }
    case 'cancelled':
      return { title: clean(`⏹️ 작업 중단: ${title}`, 250), color: COLOR.muted, fields: base };
    case 'completed':
      return {
        title: clean(`${tr.to === 'review' ? '👀 리뷰 준비' : '✅ 작업 완료'}: ${title}`, 250),
        color: COLOR.success,
        fields: compact([
          ...base,
          field('결과', r.completionReason ? (COMPLETION_LABEL[r.completionReason] ?? clean(r.completionReason, 40)) : undefined),
          field('변경', diffStatText(r.diffStat)),
          field('브랜치', r.branch ? `\`${clean(r.branch, 80)}\`` : undefined),
          field('테스트 결과', '확인 불가 (Cezar API 미제공)'),
          ...linksField(r, c),
        ]),
      };
    case 'failed':
      return {
        title: clean(`❌ 작업 실패: ${title}`, 250),
        color: COLOR.danger,
        description: r.error ? `\`\`\`\n${clean(r.error, 800).replace(/```/g, "'''")}\n\`\`\`` : '오류 메시지 없음',
        fields: [...base, ...linksField(r, c)],
      };
  }
}

/** `/task` detail. */
export function renderRunDetail(r: RunRecord, c: RenderContext, now: Date): APIEmbed {
  const waitingForLimit = isUsageLimitWait(r);
  const fields = compact([
    field('상태', statusLabel(r.status) + (r.activity === 'monitoring' ? ' (하위 작업 모니터링)' : '')),
    field('프로젝트', projectName(c.projectId, c.project)),
    field('ID', `\`${r.id}\``, false),
    field('워크플로', r.workflow ? clean(r.workflow, 80) : undefined),
    field('에이전트', r.runner ? clean(r.runner, 40) : '확인 불가'),
    field('브랜치', r.branch ? `\`${clean(r.branch, 80)}\`` : undefined),
    field('변경', diffStatText(r.diffStat)),
    field('완료 사유', r.completionReason ? (COMPLETION_LABEL[r.completionReason] ?? clean(r.completionReason, 40)) : undefined),
    field('토큰', r.tokensUsed !== undefined && r.tokensUsed > 0 ? r.tokensUsed.toLocaleString('en-US') : undefined),
    field('비용', r.costUsd !== undefined ? `$${r.costUsd.toFixed(2)}` : undefined),
    field('생성', `${when(r.createdAt)} (${age(r.createdAt, now)})`),
    field('시작', r.startedAt ? when(r.startedAt) : undefined),
    field('종료', r.finishedAt ? when(r.finishedAt) : undefined),
    field('마지막 활동', r.lastActivityAt ? age(r.lastActivityAt, now) : undefined),
    field('토큰 제한 대기', waitingForLimit || r.autoResumeAt ? limitWaitText(r) : undefined, false),
    field('질문 대기', attentionText(r) ? `${attentionText(r)}\n→ #questions 채널에서 답변하십시오.` : undefined, false),
    field('오류', r.error ? clean(r.error, 900) : undefined, false),
    ...linksField(r, c),
  ]);
  return { title: clean(`${statusLabel(r.status)} ${runTitle(r)}`, 250), color: r.status === 'failed' ? COLOR.danger : r.status === 'done' ? COLOR.success : COLOR.info, fields: fields.slice(0, 25) };
}
