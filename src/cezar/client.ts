import type { z } from 'zod';
import {
  asMergePrCard,
  healthSchema,
  managerMessagesResponseSchema,
  managersResponseSchema,
  mergeStateResponseSchema,
  okResponseSchema,
  type Health,
  type ManagerSummary,
  type MergePrCard,
  type MergeState,
} from './contract.js';

/** The server answered with a non-2xx status. */
export class CezarHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly serverMessage: string | undefined,
    route: string,
  ) {
    super(`Cezar ${route} answered HTTP ${status}${serverMessage ? `: ${serverMessage}` : ''}`);
    this.name = 'CezarHttpError';
  }
}

/** No answer: connection refused, reset or timed out. The request may or may not have been applied. */
export class CezarUnreachableError extends Error {
  constructor(route: string, cause: unknown) {
    super(`Cezar ${route} unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'CezarUnreachableError';
  }
}

/** The server answered 2xx with a body that does not match the 0.20.0 contract. */
export class CezarContractError extends Error {
  constructor(route: string, detail: string) {
    super(`Cezar ${route} response does not match the 0.20.0 contract: ${detail}`);
    this.name = 'CezarContractError';
  }
}

export interface MessagesPage {
  cards: MergePrCard[];
  /** Smallest seq on the page (for `before=` paging); undefined on an empty page. */
  oldestSeq: number | undefined;
  hasMore: boolean;
}

export type MergeStateResult = { available: true; state: MergeState } | { available: false; reason: string };

/** What the approval service needs from Cezar. Implemented over HTTP below, faked in tests. */
export interface CezarApi {
  health(): Promise<Health>;
  listManagers(): Promise<ManagerSummary[]>;
  listMessages(managerId: string, opts: { pending?: boolean; before?: number; limit?: number }): Promise<MessagesPage>;
  decide(managerId: string, actionId: string, decision: 'approve' | 'reject'): Promise<void>;
  mergeState(projectId: string, prNumber: number, refresh: boolean): Promise<MergeStateResult>;
}

/**
 * Generic loopback access for feature modules: each module declares its own zod
 * schema for the official 0.20.0 route it reads, in its own contract file.
 * `route` is relative to `/api/v1` and must start with `/`.
 */
export interface CezarHttp {
  get<T>(route: string, schema: z.ZodType<T>, opts?: { timeoutMs?: number }): Promise<T>;
  post<T>(route: string, schema: z.ZodType<T>, body: unknown, opts?: { timeoutMs?: number }): Promise<T>;
}

export interface HttpCezarClientOptions {
  baseUrl: string;
  timeoutMs: number;
  decisionTimeoutMs: number;
  fetchImpl?: typeof fetch;
}

/**
 * Loopback HTTP client for the Cezar 0.20.0 API. Node's fetch sends no `Origin`
 * header, which the Cezar same-origin write guard accepts for local callers.
 */
export class HttpCezarClient implements CezarApi, CezarHttp {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpCezarClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    route: string,
    schema: z.ZodType<T>,
    body?: unknown,
    timeoutMs = this.opts.timeoutMs,
  ): Promise<T> {
    const url = `${this.opts.baseUrl}/api/v1${route}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new CezarUnreachableError(`${method} ${route}`, cause);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch (cause) {
      if (!res.ok) throw new CezarHttpError(res.status, undefined, `${method} ${route}`);
      throw new CezarUnreachableError(`${method} ${route}`, cause);
    }
    if (!res.ok) {
      const msg = typeof json === 'object' && json !== null && typeof (json as { error?: unknown }).error === 'string' ? (json as { error: string }).error : undefined;
      throw new CezarHttpError(res.status, msg, `${method} ${route}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new CezarContractError(`${method} ${route}`, parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; '));
    return parsed.data;
  }

  get<T>(route: string, schema: z.ZodType<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (!route.startsWith('/')) throw new Error('route must start with /');
    return this.request('GET', route, schema, undefined, opts.timeoutMs);
  }

  post<T>(route: string, schema: z.ZodType<T>, body: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (!route.startsWith('/')) throw new Error('route must start with /');
    return this.request('POST', route, schema, body ?? {}, opts.timeoutMs);
  }

  health(): Promise<Health> {
    return this.request('GET', '/health', healthSchema);
  }

  async listManagers(): Promise<ManagerSummary[]> {
    return (await this.request('GET', '/workspace/managers', managersResponseSchema)).managers;
  }

  async listMessages(managerId: string, opts: { pending?: boolean; before?: number; limit?: number }): Promise<MessagesPage> {
    const q = new URLSearchParams();
    if (opts.pending) q.set('pending', '1');
    if (opts.before !== undefined) q.set('before', String(opts.before));
    q.set('limit', String(Math.min(500, Math.max(1, opts.limit ?? 100))));
    const res = await this.request('GET', `/workspace/managers/${encodeURIComponent(managerId)}/messages?${q.toString()}`, managerMessagesResponseSchema);
    const cards: MergePrCard[] = [];
    let oldestSeq: number | undefined;
    for (const message of res.messages) {
      oldestSeq = oldestSeq === undefined ? message.seq : Math.min(oldestSeq, message.seq);
      const card = asMergePrCard(message);
      if (card) cards.push(card);
    }
    return { cards, oldestSeq, hasMore: res.hasMore };
  }

  async decide(managerId: string, actionId: string, decision: 'approve' | 'reject'): Promise<void> {
    await this.request(
      'POST',
      `/workspace/managers/${encodeURIComponent(managerId)}/actions/${encodeURIComponent(actionId)}/decision`,
      okResponseSchema,
      { decision },
      this.opts.decisionTimeoutMs,
    );
  }

  async mergeState(projectId: string, prNumber: number, refresh: boolean): Promise<MergeStateResult> {
    const route = `/p/${encodeURIComponent(projectId)}/github/prs/${prNumber}/merge-state${refresh ? '?refresh=1' : ''}`;
    const res = await this.request('GET', route, mergeStateResponseSchema);
    return res.available ? { available: true, state: res.mergeState } : { available: false, reason: res.reason };
  }
}
