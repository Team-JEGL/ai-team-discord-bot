#!/usr/bin/env node
/**
 * Claude Code status-line wrapper (secondary Claude source, interactive sessions).
 *
 * Claude Code runs the configured status-line command on each refresh with a JSON
 * document on stdin. This wrapper:
 *  1. runs the user's previous status-line command (saved by the installer) with the
 *     very same stdin and passes its stdout/exit code through unchanged — the visible
 *     status line does not change;
 *  2. records only `rate_limits.{five_hour,seven_day}.{used_percentage,resets_at}`
 *     into the shared observation file (lock + atomic replace);
 *  3. exits. It never stays resident and never calls a model or any network service.
 * A failure to record is silent: the status line must never break because of it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeAccountKey, defaultClaudeStorePath, fromStatusline, recordObservation } from './claude-store.js';
import { isMain } from './main-guard.js';

const MAX_INPUT = 1_000_000;

export function defaultOriginalPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '' ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config');
  return path.join(base, 'ai-team-usage', 'statusline-original.json');
}

/** The previous status-line command saved by the installer, or null (there was none). */
export function readOriginalCommand(file: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { statusLine?: { command?: unknown } | null };
    const c = j.statusLine?.command;
    return typeof c === 'string' && c.trim() !== '' ? c : null;
  } catch {
    return null;
  }
}

function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    const done = () => {
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => {
      if (data.length < MAX_INPUT) data += c;
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

/** Runs the original command through the shell (as Claude Code does), piping stdin/stdout through. */
function runOriginal(command: string, input: string, out: NodeJS.WritableStream): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.on('data', (c: Buffer) => out.write(c));
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export interface WrapperOptions {
  input: string;
  out: NodeJS.WritableStream;
  originalCommand: string | null;
  storeFile: string;
  accountKey: string;
  now?: Date;
}

/** One status-line refresh. Returns the exit code to use. */
export async function runWrapper(o: WrapperOptions): Promise<number> {
  const record = (async () => {
    try {
      const obs = fromStatusline(JSON.parse(o.input), o.now ?? new Date(), o.accountKey);
      if (obs) await recordObservation(o.storeFile, obs, o.now ?? new Date(), 300);
    } catch {
      // never break the status line
    }
  })();
  const code = o.originalCommand ? await runOriginal(o.originalCommand, o.input, o.out) : 0;
  await record;
  return code;
}

export async function main(): Promise<number> {
  const input = await readStdin(2_000);
  return runWrapper({
    input,
    out: process.stdout,
    originalCommand: readOriginalCommand(process.env.AI_USAGE_STATUSLINE_ORIGINAL || defaultOriginalPath()),
    storeFile: defaultClaudeStorePath(),
    accountKey: claudeAccountKey(),
  });
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 0;
    },
  );
}
