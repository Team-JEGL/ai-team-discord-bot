# ai-team-discord-bot

Discord integration for the Cezar AI Team. A Discord **Gateway** bot (no public HTTP endpoint) that talks to the **loopback** Cezar 0.20.0 API on the home server.

This first release (Phase 1–2) delivers:

- **Approvals (`#approvals`)** — PR merge cards (`merge-pr`) proposed by the existing Cezar manager are posted automatically with **승인 / 거절 / 상세 보기** buttons. Decisions go through Cezar's official manager decision API only.
- **`/help`** and **`/status`** slash commands.

Everything else in the roadmap (manager chat, questions, tasks, server, usage, daily report, `/manager` … `/resume`) is **not** registered yet; `/help` lists it as "준비 중". No command pretends to work.

## How approvals work

| Step | What happens |
| --- | --- |
| Detect | `GET /api/v1/workspace/events?slim=1` (SSE, `manager-message`) is the fast path. On every (re)connect, on a manager pending-count change and every `BOT_RECONCILE_INTERVAL_SECONDS`, the bot re-reads `GET /workspace/managers/:id/messages?pending=1` (paged with `before`) and recent history. |
| Show | Project, PR number/title, GitHub link (from Cezar merge-state), proposed head SHA, method, the manager's reason, status. Task links, change summaries and CI are not part of the 0.20.0 card contract; CI/review are shown in **상세 보기** from Cezar's merge-state. |
| Decide | Owner only, in `#approvals` only. The bot (1) takes an atomic SQLite claim on `managerId + actionId` (double clicks, replays, a second process → refused), (2) re-reads the official card (still `pending`, same project / PR / head SHA / method), (3) for approval re-reads PR merge-state with `refresh=1` (open, same head, not draft, no failing or pending checks, no changes requested, no conflict, `eligibility=ready`, `canMerge`, squash), then (4) calls `POST /workspace/managers/:id/actions/:actionId/decision` **once**. |
| Result | `{ok:true}` is not "merged": the bot reads the final card (`done` / `failed` / `rejected`) and redraws the Discord card with buttons disabled. |
| Sync | A card decided on the Cezar web closes the Discord buttons (SSE or reconcile). A late duplicate frame never reopens a card (statuses are monotonic). |
| Never | No GitHub CLI/API writes, no automatic re-approval, no retry after a lost decision answer, no decisions on cards without a head SHA, older than `BOT_APPROVAL_MAX_AGE_HOURS`, or proposed without an explicit `squash` method (the decision body has no method, so an unpinned card would merge with whatever default Cezar reads later). |

## Security

- Only `DISCORD_OWNER_ID`, only in `DISCORD_GUILD_ID`, never from bots; re-checked on every command and button.
- Slash commands only in configured channels; decision buttons only on cards in `DISCORD_APPROVALS_CHANNEL_ID`.
- The button carries only the action id; the manager id comes from config and the target is re-verified against Cezar before deciding.
- `CEZAR_API_URL` must be loopback; the bot opens no port and needs no Discord administrator permission (Guilds intent only, no message content).
- Logs are JSON on stdout, with tokens masked; config errors name variables, never values. Cards use `allowedMentions: none` and neutralise `@everyone`/`@here`.
- No shell execution features. The bot never approves on its own.

## Setup

Requirements: Node.js ≥ 22.13 (uses built-in `node:sqlite`), a running Cezar 0.20.0 with managers enabled.

```bash
npm ci --include=dev
npm run check          # typecheck + tests + build
```

Configuration is read from the environment. See [`.env.example`](.env.example). On the home server the real values live in `~/.config/ai-team-discord-bot/credentials.env` (outside the repository, mode 600) and are loaded by systemd's `EnvironmentFile`.

```bash
set -a; . ~/.config/ai-team-discord-bot/credentials.env; set +a
npm run build && npm start
```

State (approval mapping, claims, audit trail) is stored in SQLite at `BOT_DB_PATH` (default `~/.local/state/ai-team-discord-bot/bot.db`, mode 600).

Deployment as a systemd user service is Phase 6; an example unit is in [`deploy/ai-team-discord-bot.service`](deploy/ai-team-discord-bot.service). Operations and recovery: [`docs/operations.md`](docs/operations.md).

## Roles vs. the existing Cezar webhook

The existing Cezar Discord webhook (`discord.v1`, preset `all`) sends task events (`task.attention_required`, `task.review_ready`, `task.finished`, `task.failed`, `task.cancelled`). Manager approval cards are not webhook events, so this bot owns `#approvals` only and does not duplicate task notifications. When task/question/completion features move into the bot, the webhook's event selection must be narrowed at the same time.

## Development

```
src/
  config.ts            env validation (zod), loopback-only Cezar URL
  log.ts               JSON logger with secret masking
  db.ts                SQLite (node:sqlite): approvals, audit trail, kv
  cezar/contract.ts    the 0.20.0 contract subset (zod)
  cezar/client.ts      loopback HTTP client
  cezar/events.ts      SSE parser + reconnecting stream
  approvals/service.ts detection, verification, decision, reconcile
  approvals/view.ts    pure card view model
  discord/*            access policy, rendering, commands, gateway client
  app.ts               runtime wiring (SSE + reconcile timer)
  main.ts              process entry point
test/                  unit, contract (mock HTTP server), integration (mock SSE) tests
```
