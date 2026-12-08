# Subscription usage limits (`/usage`, `src/usage-limits`)

`/usage` keeps its original Cezar embed (availability, Cezar-recorded limit holds, running tasks' `liveUsage`) and adds one embed per tool with the **subscription** limits read directly from each vendor CLI. The collector is a standalone module with no Discord or Cezar dependency, so other consumers (e.g. the Cezar manager's task-assignment policy) can use the same JSON.

## Sources (verified 2026-12-09)

| Tool | Installed | Interface | Official? | Model tokens | Provides |
| --- | --- | --- | --- | --- | --- |
| Codex | codex-cli 0.174.0 | `codex app-server` JSON-RPC `account/rateLimits/read` | Yes — OpenAI's app-server protocol (`codex app-server generate-json-schema`); the CLI labels the subcommand *experimental* | none (no turn) | 5-hour + weekly used %, reset time, plan, `ordinaryUsageAllowed`, per-`limitId` (model) buckets |
| Antigravity | agy 1.5.26 | `agy usage --json` ("Show account quota usage") | Yes — CLI command | 0 (`num_turns: 0`, `total_tokens: 0`) | weekly remaining fraction per **model group** (+ model list), reset time. No 5-hour window. |
| Claude Code | 2.1.337 | — | No official non-interactive source | — | **N/A**. `/usage` is an in-session command; the status-line `rate_limits` field is only given to a running session's status-line script after its first API response. |

No source reports absolute usage / limit numbers; they are `null` → **N/A**. `remainingPercent` is the complement of the one reported percentage (Codex reports used %, agy reports remaining fraction); nothing else is derived.

**Safety.** Only `initialize`, `initialized` and `account/rateLimits/read` can be sent to `codex app-server` (`CODEX_ALLOWED`); credit-consuming calls (`rateLimitResetCredit…`) are impossible by construction. Responses are parsed through a whitelist: `accountId`, reset-credit ids, upsell banners and credit balances are dropped. Child stderr is discarded; errors are reduced to fixed texts (`codex 실행 실패 (ENOENT)`, `… 오류 (code -32000)`, `응답 시간 초과`). Credential files are never read.

## Status model

| Status | Meaning | Figures |
| --- | --- | --- |
| `OK` | Live query succeeded now | fresh; `lastSuccessAt = fetchedAt` |
| `N/A` | No supported read-only interface | none (never guessed) |
| `UNKNOWN` | Query failed now (`error` says why) | the last successful figures with `fromCache: true` and their `lastSuccessAt`, or none |

Tools are queried in parallel and isolated: one failure never hides the others. The bot stores the last report in SQLite (`ops_subscription_usage_cache`) and re-queries at most every 30 s.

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
```

Exit code 0 whenever a report was printed (even with UNKNOWN tools); 2 for bad arguments. `--cache` reuses the previous report for failed tools and writes the new one (mode 600). Executables: `USAGE_CODEX_BIN`, `USAGE_AGY_BIN`, `USAGE_CLAUDE_BIN`.

## Bot configuration

| Variable | Default | |
| --- | --- | --- |
| `BOT_SUBSCRIPTION_USAGE` | `on` | `off` hides the subscription embeds (the Cezar embed stays) |
| `BOT_USAGE_CODEX_BIN` / `BOT_USAGE_AGY_BIN` / `BOT_USAGE_CLAUDE_BIN` | `codex` / `agy` / `claude` | command name on the service PATH, or an absolute path |
| `BOT_USAGE_QUERY_TIMEOUT_SECONDS` | `30` | per-tool query timeout |

The service runs the CLIs as the service user with its `HOME`, so they use that user's existing CLI login. Under systemd the PATH usually lacks nvm's `codex`: set `BOT_USAGE_CODEX_BIN` to the absolute path (`command -v codex`) or add PATH in a unit override.
