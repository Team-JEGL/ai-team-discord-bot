#!/usr/bin/env node
/**
 * Installs / removes the status-line wrapper in Claude Code's user settings.
 *
 *   node dist/usage-limits/install-statusline.js [--settings <file>] [--wrapper <statusline.js>] [--dry-run]
 *   node dist/usage-limits/install-statusline.js --uninstall [--settings <file>]
 *
 * Install: a timestamped copy of the settings file is made first
 * (`settings.json.bak-YYYYMMDD-HHMMSS`); the previous `statusLine` object is saved
 * beside the wrapper's state (`~/.config/ai-team-usage/statusline-original.json`) so
 * the wrapper can keep running it; only `statusLine.command` (and `type`) change —
 * every other setting, and other `statusLine` keys such as `padding`, stay as they were.
 * Idempotent. Uninstall puts the saved `statusLine` back (or removes the key when there
 * was none), again after a timestamped backup.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultOriginalPath } from './statusline.js';
import { isMain } from './main-guard.js';

type Json = Record<string, unknown>;

export function defaultSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() !== '' ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), '.claude');
  return path.join(dir, 'settings.json');
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function wrapperCommand(nodePath: string, wrapperPath: string): string {
  return `${shq(nodePath)} ${shq(wrapperPath)}`;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readSettings(file: string): { json: Json; exists: boolean; mode: number } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { json: {}, exists: false, mode: 0o600 };
    throw err;
  }
  const json = JSON.parse(text) as unknown;
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error('settings file is not a JSON object');
  return { json: json as Json, exists: true, mode: fs.statSync(file).mode & 0o777 };
}

function atomicWrite(file: string, text: string, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
  fs.renameSync(tmp, file);
}

function backup(file: string, now: Date): string {
  let target = `${file}.bak-${stamp(now)}`;
  for (let i = 1; fs.existsSync(target); i++) target = `${file}.bak-${stamp(now)}-${i}`;
  const contents = fs.readFileSync(file);
  const fd = fs.openSync(target, 'wx', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, contents);
  } finally {
    fs.closeSync(fd);
  }
  return target;
}

export interface InstallOptions {
  settingsFile: string;
  originalFile: string;
  command: string;
  now?: Date;
  dryRun?: boolean;
}

export interface InstallResult {
  action: 'installed' | 'already-installed' | 'uninstalled' | 'not-installed';
  backup: string | null;
  hadPreviousCommand: boolean;
}

export function install(o: InstallOptions): InstallResult {
  const now = o.now ?? new Date();
  const { json, exists, mode } = readSettings(o.settingsFile);
  const current = (typeof json.statusLine === 'object' && json.statusLine !== null ? json.statusLine : null) as Json | null;
  if (current?.command === o.command) return { action: 'already-installed', backup: null, hadPreviousCommand: false };
  const hadPreviousCommand = typeof current?.command === 'string';
  if (o.dryRun) return { action: 'installed', backup: null, hadPreviousCommand };
  const bak = exists ? backup(o.settingsFile, now) : null;
  atomicWrite(o.originalFile, `${JSON.stringify({ savedAt: now.toISOString(), statusLine: current }, null, 2)}\n`, 0o600);
  const next: Json = { ...json, statusLine: { ...(current ?? {}), type: 'command', command: o.command } };
  atomicWrite(o.settingsFile, `${JSON.stringify(next, null, 2)}\n`, mode);
  return { action: 'installed', backup: bak, hadPreviousCommand };
}

export function uninstall(o: Omit<InstallOptions, 'command'> & { command: string }): InstallResult {
  const now = o.now ?? new Date();
  const { json, exists, mode } = readSettings(o.settingsFile);
  const current = (typeof json.statusLine === 'object' && json.statusLine !== null ? json.statusLine : null) as Json | null;
  if (!exists || current?.command !== o.command) return { action: 'not-installed', backup: null, hadPreviousCommand: false };
  let saved: Json | null = null;
  try {
    const s = JSON.parse(fs.readFileSync(o.originalFile, 'utf8')) as { statusLine?: unknown };
    saved = typeof s.statusLine === 'object' && s.statusLine !== null ? (s.statusLine as Json) : null;
  } catch {
    saved = null;
  }
  if (o.dryRun) return { action: 'uninstalled', backup: null, hadPreviousCommand: typeof saved?.command === 'string' };
  const bak = backup(o.settingsFile, now);
  const next: Json = { ...json };
  if (saved) next.statusLine = saved;
  else delete next.statusLine;
  atomicWrite(o.settingsFile, `${JSON.stringify(next, null, 2)}\n`, mode);
  fs.rmSync(o.originalFile, { force: true });
  return { action: 'uninstalled', backup: bak, hadPreviousCommand: typeof saved?.command === 'string' };
}

export function main(argv: string[], out = process.stdout, err = process.stderr): number {
  let settingsFile = defaultSettingsPath();
  // The wrapper next to this script, by the path it was started with (keeps a `current` symlink stable across releases).
  let wrapper = path.join(path.dirname(path.resolve(process.argv[1] ?? '.')), 'statusline.js');
  let mode: 'install' | 'uninstall' = 'install';
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--settings') settingsFile = path.resolve(String(argv[++i]));
    else if (a === '--wrapper') wrapper = path.resolve(String(argv[++i]));
    else if (a === '--uninstall') mode = 'uninstall';
    else if (a === '--dry-run') dryRun = true;
    else {
      err.write(`unknown option: ${a}\n`);
      return 2;
    }
  }
  if (!fs.existsSync(wrapper)) {
    err.write('wrapper script not found\n');
    return 2;
  }
  const opts = { settingsFile, originalFile: process.env.AI_USAGE_STATUSLINE_ORIGINAL || defaultOriginalPath(), command: wrapperCommand(process.execPath, wrapper), dryRun };
  try {
    const r = mode === 'install' ? install(opts) : uninstall(opts);
    out.write(`${JSON.stringify({ ...r, settingsFile, dryRun })}\n`);
    return 0;
  } catch {
    err.write('STATUSLINE_SETTINGS_FAILED\n');
    return 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
