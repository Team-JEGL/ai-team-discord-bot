/**
 * Child-process helpers for the read-only CLI queries. Fixed argument lists only
 * (nothing derived from user input), bounded time and output, stderr discarded
 * (it may carry account details), and failures reduced to short fixed reasons.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_OUTPUT = 1_000_000;

function rpcErrorCode(code: unknown): number | 'RPC_CODE_UNKNOWN' {
  return typeof code === 'number' && Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : 'RPC_CODE_UNKNOWN';
}

export class QueryError extends Error {}

/** Environment passed to the CLIs: what they need to find their own login, nothing else (no bot/Cezar credentials). */
const ENV_ALLOW = /^(HOME|PATH|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TMPDIR|TERM|NODE_OPTIONS|NVM_DIR|NVM_BIN|LC_\w+|XDG_\w+|CODEX_\w+|AGY_\w+|ANTIGRAVITY_\w+|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/;

export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && ENV_ALLOW.test(k)));
}

/** Kills the child's whole process group (wrappers such as npm shims included); falls back to the child. */
function killTree(child: { pid?: number | undefined; kill(sig: NodeJS.Signals): boolean }, sig: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) {
      process.kill(-child.pid, sig);
      return;
    }
  } catch {
    // group already gone or not a group leader
  }
  try {
    child.kill(sig);
  } catch {
    // already exited
  }
}

export interface ExecResult {
  stdout: string;
  code: number | null;
}

/** Runs `cmd args` and collects stdout. Rejects with a sanitised `QueryError`. */
export function execCapture(cmd: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, [...args], { stdio: ['ignore', 'pipe', 'ignore'], cwd: os.homedir(), env: childEnv(), detached: true });
    } catch (err) {
      reject(new QueryError(`${cmd} 실행 실패 (${(err as NodeJS.ErrnoException).code ?? 'spawn'})`));
      return;
    }
    let out = '';
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => {
      killTree(child, 'SIGKILL');
      reject(new QueryError(`${cmd} 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`));
    }), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      out += c;
      if (out.length > MAX_OUTPUT) finish(() => {
        killTree(child, 'SIGKILL');
        reject(new QueryError(`${cmd} 출력이 너무 큼`));
      });
    });
    child.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(new QueryError(`${cmd} 실행 실패 (${err.code ?? 'error'})`))));
    child.on('close', (code) => finish(() => resolve({ stdout: out, code })));
  });
}

/**
 * A bare command name is looked up on PATH and then in `~/.local/bin` (where the native
 * Claude Code and agy installers put their launchers — often missing from a service PATH).
 * Paths are returned unchanged; an unresolvable name is returned as is (spawn reports ENOENT).
 */
export function resolveExecutable(cmd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (cmd.includes('/')) return cmd;
  const dirs = [...(env.PATH ?? '').split(':').filter(Boolean), path.join(os.homedir(), '.local', 'bin')];
  for (const d of dirs) {
    const full = path.join(d, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // keep looking
    }
  }
  return cmd;
}

/** `<cmd> --version` → first version-looking token, or null. Never throws. */
export async function cliVersion(cmd: string, timeoutMs = 15_000): Promise<string | null> {
  try {
    const r = await execCapture(resolveExecutable(cmd), ['--version'], timeoutMs);
    const m = /\b\d{1,6}\.\d{1,6}\.\d{1,6}\b/.exec(r.stdout);
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

/**
 * Speaks newline-delimited JSON-RPC to a long-lived child (`codex app-server`):
 * sends `initialize`, then exactly the whitelisted read method, returns its result
 * and kills the child. Only methods in `allowed` can ever be sent.
 */
export function jsonRpcRead(
  cmd: string,
  args: readonly string[],
  method: string,
  allowed: ReadonlySet<string>,
  timeoutMs: number,
): Promise<unknown> {
  if (!allowed.has(method)) return Promise.reject(new QueryError(`허용되지 않은 메서드: ${method}`));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, [...args], { stdio: ['pipe', 'pipe', 'ignore'], cwd: os.homedir(), env: childEnv(), detached: true });
    } catch (err) {
      reject(new QueryError(`${cmd} 실행 실패 (${(err as NodeJS.ErrnoException).code ?? 'spawn'})`));
      return;
    }
    let buf = '';
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      killTree(child, 'SIGTERM');
      setTimeout(() => killTree(child, 'SIGKILL'), 2_000).unref();
      fn();
    };
    const send = (msg: Record<string, unknown>) => {
      if (typeof msg.method === 'string' && !allowed.has(msg.method)) throw new QueryError(`허용되지 않은 메서드: ${msg.method}`);
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };
    const timer = setTimeout(() => finish(() => reject(new QueryError(`${cmd} 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`))), timeoutMs);
    child.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(new QueryError(`${cmd} 실행 실패 (${err.code ?? 'error'})`))));
    child.on('exit', () => finish(() => reject(new QueryError(`${cmd}가 응답 전에 종료됨`))));
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_OUTPUT) {
        finish(() => reject(new QueryError(`${cmd} 출력이 너무 큼`)));
        return;
      }
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: { id?: unknown; method?: unknown; error?: { code?: unknown }; result?: unknown };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          continue;
        }
        // Server-to-client requests/notifications carry `method`; only responses are matched by id.
        if (msg.method !== undefined) continue;
        if (msg.id === 1) {
          if (msg.error) return finish(() => reject(new QueryError(`initialize 오류 (code ${rpcErrorCode(msg.error?.code)})`)));
          try {
            send({ method: 'initialized' });
            send({ id: 2, method, params: null });
          } catch (err) {
            return finish(() => reject(err));
          }
        } else if (msg.id === 2) {
          // The error message text is not forwarded: it could carry account details.
          if (msg.error) return finish(() => reject(new QueryError(`${method} 오류 (code ${rpcErrorCode(msg.error?.code)})`)));
          const result = msg.result;
          return finish(() => resolve(result));
        }
      }
    });
    try {
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ai-team-usage-limits', version: '1.0.0' } } });
    } catch (err) {
      finish(() => reject(err));
    }
  });
}
