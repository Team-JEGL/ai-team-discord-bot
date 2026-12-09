# Subscription usage limits (`/usage`, `src/usage-limits`)

`/usage` keeps its original Cezar embed (availability, Cezar-recorded limit holds, running tasks' `liveUsage`) and adds one embed per tool with the **subscription** limits read directly from each vendor CLI. The collector is a standalone module with no Discord or Cezar dependency, so other consumers (e.g. the Cezar manager's task-assignment policy) can use the same JSON.

## Sources (verified 2026-12-09)

| Tool | Installed | Interface | Official? | Model tokens | Provides |
| --- | --- | --- | --- | --- | --- |
| Codex | codex-cli 0.174.0 | `codex app-server` JSON-RPC `account/rateLimits/read` | Yes — OpenAI's app-server protocol (`codex app-server generate-json-schema`); the CLI labels the subcommand *experimental* | none (no turn) | 5-hour + weekly used %, reset time, plan, `ordinaryUsageAllowed`, per-`limitId` (model) buckets |
| Antigravity | agy 1.5.26 | `agy usage --json` ("Show account quota usage") | Yes — CLI command | 0 (`num_turns: 0`, `total_tokens: 0`) | weekly remaining fraction per **model group** (+ model list), reset time. No 5-hour window. |
| Claude Code | 2.1.340 | **Primary:** Cezar task records `liveUsage.limits` (GET `/p/:project/runs/:id`), which Cezar fills from Claude Code's stream-json `rate_limit_event.unifiedWindows`. **Secondary:** status-line wrapper (`rate_limits.*`) in interactive sessions | Cezar API: official. `rate_limit_event.unifiedWindows`: **not in Claude Code's public docs** (may change). Status-line `rate_limits`: official | none — piggybacks on tasks/sessions that run anyway | 5-hour + weekly used %, reset time, observation time. No per-model figures. |

No source reports absolute usage / limit numbers; they are `null` → **N/A**. `remainingPercent` is the complement of the one reported percentage (Codex reports used %, agy reports remaining fraction); nothing else is derived.

**Safety.** Only `initialize`, `initialized` and `account/rateLimits/read` can be sent to `codex app-server` (`CODEX_ALLOWED`); credit-consuming calls (`rateLimitResetCredit…`) are impossible by construction. Responses are parsed through a whitelist: `accountId`, reset-credit ids, upsell banners and credit balances are dropped. Child stderr is discarded; errors are reduced to fixed texts (`codex 실행 실패 (ENOENT)`, `… 오류 (code -32000)`, `응답 시간 초과`). Credential files are never read.

## Claude Code observations

Verified 2026-12-09: Cezar runs Claude headless (`claude --print --input-format stream-json --output-format stream-json`), where the status-line command is **never invoked** (control test: it is invoked in interactive mode). The stream-json output carries `rate_limit_event` with `unifiedWindows.five_hour|seven_day.{utilization,resetsAt}`; Cezar keeps it on the run record as `liveUsage` (`{ at, limits: [{ window, utilization 0..1, resetsAt }] }`), **also after the run has ended**.

| | Primary (Cezar) | Secondary (status line) |
| --- | --- | --- |
| Covers | headless Cezar tasks | interactive Claude Code sessions |
| Read by | `/usage` (and the CLI): GET runs-index + the 12 most recently active run records, newest Claude `liveUsage` | `dist/usage-limits/statusline.js`, run by Claude Code on each status-line refresh |
| Stored as | slot `cezar-run|<account>` | slot `statusline|<account>` |

**Shared file** `${XDG_STATE_HOME:-~/.local/state}/ai-team-usage/claude-rate-limits.json` (env `AI_USAGE_CLAUDE_STATE`, bot `BOT_USAGE_CLAUDE_STATE_FILE`), mode 600. Every write holds `<file>.lock` (O_EXCL, stale after 10 s, writers give up after a short wait) and replaces the file by temp file + rename; a slot only moves forward in observation time. Stored: source, account key, observation time, per window used % and reset time, and the verified Cezar profile ID for Cezar observations. Not stored: session id, paths, transcript, model text, account id, credentials.

**Account key** = first 16 hex of SHA-256 of the Claude Code config directory (`CLAUDE_CONFIG_DIR`, default `~/.claude`) — one login per directory. Only observations with the bot's account key (`BOT_USAGE_CLAUDE_CONFIG_DIR`, default `~/.claude`, or `CLAUDE_CONFIG_DIR` when set) and the same window kind are compared. To enable the Cezar source, set `AI_USAGE_CEZAR_CLAUDE_PROFILE` to the Cezar profile ID for that same directory. The run must record the expected profile on every started agent step, and the observation must follow the latest step start. Earlier cached Cezar observations without profile attribution are ignored.

**Selection** per window: the newest observation whose reset time is still ahead; ties prefer the primary source. When every observation of a window has reset, it is shown as **만료** with no percentage (never as current usage). Status: `OK` when at least one window is valid; `N/A` when there are none / all expired; `UNKNOWN` when the primary query failed and nothing valid is stored, or the file is unreadable.

**Unofficial field changes.** Anything off-shape in `liveUsage` is dropped, not guessed: unknown window names, utilization outside 0..1 (e.g. a switch to percent), non-ISO or missing reset time, missing observation time. One source failing never affects the other.

### Status-line wrapper (interactive sessions)

```bash
node ~/.local/share/ai-team-discord-bot/current/dist/usage-limits/install-statusline.js --dry-run
node ~/.local/share/ai-team-discord-bot/current/dist/usage-limits/install-statusline.js        # install
node ~/.local/share/ai-team-discord-bot/current/dist/usage-limits/install-statusline.js --uninstall
```

Install backs up `~/.claude/settings.json` to `settings.json.bak-YYYYMMDD-HHMMSS`, saves the previous `statusLine` to `~/.config/ai-team-usage/statusline-original.json`, and changes only `statusLine.type`/`command` (other keys such as `padding`, and every other setting, are kept). The wrapper runs the previous command with the same stdin and prints its output unchanged (no previous command → empty status line, as before), records `rate_limits`, and exits — nothing stays resident, nothing calls a model or the network. It is referenced through the stable `current` release link.

## Status model

| Status | Meaning | Figures |
| --- | --- | --- |
| `OK` | Live query succeeded now | fresh; `lastSuccessAt = fetchedAt` |
| `N/A` | No supported read-only interface | none (never guessed) |
| `UNKNOWN` | Query failed, or an expected usage value is missing or outside its range | Valid windows from the current query only |

Tools are queried in parallel and isolated: one failure never hides the others. The bot stores the last report in SQLite (`ops_subscription_usage_cache`) and re-queries at most every 30 s. The in-memory report withholds each window after its reset time. A failed query does not reuse a previous report because the current CLI account cannot be verified.

## JSON (schema v1) — `src/usage-limits/schema.ts`

```jsonc
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-08T22:34:32.484Z",
  "tools": [{
    "tool": "codex",                    // codex | claude | agy
    "displayName": "Codex",
    "status": "OK",                     // OK | N/A | UNKNOWN
    "fetchedAt": "…", "lastSuccessAt": "…", "fromCache": false,
    "cliVersion": "0.174.0",
    "source": { "interface": "codex app-server · account/rateLimits/read", "official": true, "note": "…" },
    "plan": "plus", "usageAllowed": false,
    "limits": [{
      "id": "codex:codex:weekly", "scopeKind": "account", "scope": "계정 전체", "models": [],
      "window": "weekly", "windowMinutes": 10080, "label": "주간",
      "usedPercent": 100, "remainingPercent": 0, "used": null, "limit": null, "unit": null,
      "resetsAt": "2026-12-10T11:26:01.000Z", "limitReached": true
    }],
    "error": null, "notes": ["…"]
  }]
}
```

`scopeKind`: `account` (whole subscription), `model-group` (agy groups), `model` (Codex per-model `limitId`). A breaking change bumps `schemaVersion`.

## CLI

```bash
node dist/usage-limits/cli.js                         # all tools, JSON on stdout
node dist/usage-limits/cli.js --tool codex,agy --cache ~/.local/state/ai-team-discord-bot/usage-limits.json
node dist/usage-limits/cli.js --tool claude --cezar-url http://127.0.0.1:4321   # or --no-cezar (stored observations only)
```

Exit code 0 whenever a report was printed (even with UNKNOWN tools); 2 for bad arguments. `--cache` writes the latest report (mode 600). Executables: `USAGE_CODEX_BIN`, `USAGE_AGY_BIN`, `USAGE_CLAUDE_BIN`.

## Bot configuration

| Variable | Default | |
| --- | --- | --- |
| `BOT_SUBSCRIPTION_USAGE` | `on` | `off` hides the subscription embeds (the Cezar embed stays) |
| `BOT_USAGE_CODEX_BIN` / `BOT_USAGE_AGY_BIN` / `BOT_USAGE_CLAUDE_BIN` | `codex` / `agy` / `claude` | command name on the service PATH, or an absolute path |
| `BOT_USAGE_QUERY_TIMEOUT_SECONDS` | `30` | per-tool query timeout |
| `BOT_USAGE_CLAUDE_STATE_FILE` | `~/.local/state/ai-team-usage/claude-rate-limits.json` | shared Claude observation file (absolute path) |
| `BOT_USAGE_CLAUDE_CONFIG_DIR` | `CLAUDE_CONFIG_DIR` or `~/.claude` | Claude config directory to report on |
| `AI_USAGE_CEZAR_CLAUDE_PROFILE` | unset | Explicit Cezar profile ID for the same Claude config directory. Also applies to the standalone CLI. |

Bare executable names are looked up on PATH, then in `~/.local/bin` (native Claude Code / agy installers), so `claude --version` works under a service PATH without `~/.local/bin`.

The service runs the CLIs as the service user with its `HOME`, so they use that user's existing CLI login. Under systemd the PATH usually lacks nvm's `codex`: set `BOT_USAGE_CODEX_BIN` to the absolute path (`command -v codex`) or add PATH in a unit override.
