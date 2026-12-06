import { createHash } from 'node:crypto';
import { isSafePublicLink } from '../../config.js';

/**
 * Deep links verified against the Cezar 0.20.0 web bundle (web/dist/assets): the cockpit uses
 * history routing (`/manager/:id`, `/p/:projectId/tasks/:id`) and the server serves the shell
 * for those paths. A link is returned only when it passes `isSafePublicLink`.
 */
export function managerLink(publicUrl: string | undefined, managerId: string): string | undefined {
  if (!publicUrl) return undefined;
  const url = `${publicUrl}/manager/${encodeURIComponent(managerId)}`;
  return isSafePublicLink(url) ? url : undefined;
}

export function taskLink(publicUrl: string | undefined, projectId: string, runId: string): string | undefined {
  if (!publicUrl) return undefined;
  const url = `${publicUrl}/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}`;
  return isSafePublicLink(url) ? url : undefined;
}

/**
 * Cezar chat markers → readable text: `[[task:project/run]]` becomes `작업 project/run8`
 * (a Markdown link when a safe public URL exists), `[[pr:project/N]]` becomes `PR project#N`,
 * any other `[[kind:value]]` keeps its value.
 */
export function convertMarkers(text: string, publicUrl: string | undefined): string {
  return text.replace(/\[\[([a-z-]+):([^\]\n]{1,200})\]\]/g, (_m, kind: string, value: string) => {
    if (kind === 'task') {
      const slash = value.indexOf('/');
      if (slash > 0) {
        const project = value.slice(0, slash);
        const run = value.slice(slash + 1);
        const label = `작업 ${project}/${run.slice(0, 8)}`;
        const link = taskLink(publicUrl, project, run);
        return link ? `[${label}](<${link}>)` : label;
      }
      return `작업 ${value}`;
    }
    if (kind === 'pr') {
      const slash = value.lastIndexOf('/');
      return slash > 0 ? `PR ${value.slice(0, slash)}#${value.slice(slash + 1)}` : `PR ${value}`;
    }
    return value;
  });
}

export interface AskQuestionView {
  header: string;
  question: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string | undefined }>;
}

/** One question's answer: the chosen labels plus an optional free-text "other". */
export interface QuestionAnswer {
  labels: string[];
  other?: string;
}

/**
 * The answer text exactly as Cezar's web ask card sends it (web/dist/assets/ask-card-*.js,
 * functions `E` and the submit handler): one line per question, `Header: label, label, other`,
 * joined by `\n`. The free text is trimmed and its whitespace collapsed, as the web does.
 */
export function formatAskAnswer(questions: AskQuestionView[], answers: QuestionAnswer[]): string {
  return questions
    .map((q, i) => {
      const a = answers[i] ?? { labels: [] };
      const other = a.other?.trim().replace(/\s+/g, ' ') ?? '';
      return `${q.header}: ${[...a.labels, ...(other ? [other] : [])].join(', ')}`;
    })
    .join('\n');
}

/** RFC 4122 v5 (SHA-1, name-based) UUID: a retried answer to the same ask always carries the same key. */
const NAMESPACE = '6f1c2a4e-3b7d-5e8f-9a0b-1c2d3e4f5a6b';
export function uuidV5(name: string, namespace = NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Discord's `<t:unix:R>` relative timestamp, or the raw text when unparsable. */
export function discordTime(iso: string, style: 'R' | 'f' = 'R'): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : `<t:${Math.floor(t / 1000)}:${style}>`;
}

export function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
