#!/usr/bin/env node
/**
 * `node dist/usage-limits/cli.js [--tool codex,agy,claude] [--cache <file>] [--timeout <sec>]`
 *
 * Prints one `UsageReport` (schema v1, see schema.ts) as JSON on stdout — the
 * interface for other consumers such as the Cezar manager. With `--cache`, the
 * previous report in that file backs failed tools (`fromCache: true`) and the
 * new report is written back (mode 600). Read-only: no model request is made.
 * Exit 0 whenever a report was printed, even if some tools are UNKNOWN.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectSubscriptionUsage, parseReport } from './collect.js';
import { TOOL_IDS, type ToolId } from './schema.js';

const HELP = `usage: ai-usage-limits [--tool codex,agy,claude] [--cache <file>] [--timeout <sec>] [--compact]
Prints the subscription usage-limit report (schemaVersion 1) as JSON.
Env: USAGE_CODEX_BIN, USAGE_AGY_BIN, USAGE_CLAUDE_BIN override the executables.
`;

export async function main(argv: string[], out = process.stdout, err = process.stderr): Promise<number> {
  let tools: ToolId[] = [...TOOL_IDS];
  let cache: string | undefined;
  let timeoutMs = 30_000;
  let compact = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tool') {
      const list = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const bad = list.find((t) => !(TOOL_IDS as readonly string[]).includes(t));
      if (bad !== undefined || list.length === 0) {
        err.write(`unknown tool: ${bad ?? '(none)'}\n${HELP}`);
        return 2;
      }
      tools = list as ToolId[];
    } else if (a === '--cache') cache = argv[++i];
    else if (a === '--timeout') timeoutMs = Math.max(1, Number(argv[++i])) * 1000;
    else if (a === '--compact') compact = true;
    else if (a === '-h' || a === '--help') {
      out.write(HELP);
      return 0;
    } else {
      err.write(`unknown option: ${a}\n${HELP}`);
      return 2;
    }
  }
  if (!Number.isFinite(timeoutMs)) {
    err.write(`invalid --timeout\n${HELP}`);
    return 2;
  }
  let previous;
  if (cache) {
    try {
      previous = parseReport(fs.readFileSync(cache, 'utf8'));
    } catch {
      previous = undefined;
    }
  }
  const report = await collectSubscriptionUsage({
    tools,
    previous,
    timeoutMs,
    codexBin: process.env.USAGE_CODEX_BIN || undefined,
    agyBin: process.env.USAGE_AGY_BIN || undefined,
    claudeBin: process.env.USAGE_CLAUDE_BIN || undefined,
  });
  const text = JSON.stringify(report, null, compact ? undefined : 2);
  if (cache) {
    try {
      fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
      const tmp = `${cache}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, cache);
    } catch {
      err.write('cache write failed\n');
    }
  }
  out.write(`${text}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
