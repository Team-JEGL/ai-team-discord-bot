# ai-team-discord-bot

Discord operating interface for the Cezar AI Team. A Discord **Gateway** bot (no public HTTP endpoint, no extra tunnel or port) that talks only to the **loopback** Cezar 0.20.0 API on the home server and uses only its official routes.

## Channels and commands

All commands are guild slash commands, owner-only, accepted only in the nine configured channels. Replies are ephemeral unless noted.

| Channel | What the bot does | Commands |
| --- | --- | --- |
| `#approvals` | Posts the existing manager's `merge-pr` proposals with **승인 / 거절 / 상세 보기**; decisions go through Cezar's manager decision API only; cards close when decided on the web. | `/approvals` |
| `#manager` | Two-way chat with the **existing** Cezar manager (same session as the web; no new manager is created). Settled replies, important watch notes and web-typed user messages are mirrored (`BOT_MANAGER_MIRROR`), long text split. | `/manager message text:<…> [force]`, `/manager history [count]`, `/manager status`, `/manager stop` |
| `#questions` | Open manager questions (`CEZ:ASK` cards) and task questions (`attentionRequest`) with option buttons, multi-select, or **직접 입력** (modal). One answer per question; answered-on-web closes the card. | `/questions` |
| `#tasks` `#completed` `#errors` | Important task transitions (created, started, waiting, limit-wait, runner change, cancelled, resumed) / completions (done, review) / failures — **only with `BOT_TASK_NOTIFICATIONS=on`** (see *Webhook roles*). Cezar API outage + recovery and manager-reported CI/automation failures always go to `#errors`. | `/projects`, `/tasks [project] [status] [limit]`, `/task id`, `/stop id`, `/resume id [message]` (both behind a confirm button) |
| `#server` | CPU, RAM, swap, disk, CPU temperature, uptime, Docker, `cezar` / `ssh-agent` / bot (user units), `cloudflared` (system unit). Threshold / service alerts with cooldown and one recovery message; a daily status board edited in place. | `/server` |
| `#usage` | Agent availability (`/providers/status`) and usage-limit holds recorded by Cezar on tasks/manager turns. Posts only on change. `/usage` also shows **subscription limits** per tool (Codex, Claude Code, agy): 5-hour / weekly / per-model-group usage and remaining %, progress bars, reset time (KST) and time left, last fetch — see [docs/usage-limits.md](docs/usage-limits.md). | `/usage`, `/agents` |
| `#daily-report` | Daily report at `BOT_DAILY_REPORT_TIME` (default **22:00 Asia/Seoul**), once per local day, also when the bot comes up later that day. | `/report` |
| any | | `/help`, `/status` |

### Not available from the official API (shown as "확인 불가", never estimated)

- Claude Code usage % comes from observations (Cezar task records' `rate_limit_event`, status-line wrapper) with their time and validity — expired windows are not shown as current; absolute usage / limit numbers for every tool (no source reports them). Codex and agy usage % come from their own CLIs, not from Cezar ([docs/usage-limits.md](docs/usage-limits.md)).
- Token usage via Cezar; provider usage windows are internal to Cezar (no HTTP route). Only limits Cezar recorded on a task (`usageLimitHolds`, `autoResumeAt`), a running task's `liveUsage.limits` and the manager's `resumeAt` are shown; reset times only when Cezar states them.
- Test results of a task, deployment failures, GitHub authentication errors as such (only indirectly via the manager snapshot's `prsUnavailable` / `pr-checks-failing`).
- Commit links (task commits may be unpushed local SHAs; the branch is shown instead); PR merge time (the merge card has no decision timestamp; the daily report counts by proposal time and says so); "next plan" (derived from queued tasks only).
- Change summary / CI on the approval card itself: CI and review come from Cezar's merge-state on **상세 보기** and before approval.
- The text of a task answer given on the web (the card then says "웹 또는 다른 경로에서 처리됨"); image/attachment answers.
- **Plain chat messages in `#manager`**: would need the privileged *Message Content* intent. The bot uses slash commands only (Guilds intent). Enabling it is a user decision (Developer Portal) plus a code change.

## Safety model

- Only `DISCORD_OWNER_ID`, only in `DISCORD_GUILD_ID`, never from bots; re-checked on every command, button, select and modal. Components only on messages of the same registered channel, and of the module's own channel (`#approvals`, `#questions`, `#manager`).
- Buttons carry opaque ids only; the manager id comes from config; the target is re-read from Cezar right before acting.
- **No double actions**: approval decisions and question answers take an atomic SQLite claim first; `/stop` and `/resume` use single-use confirm tokens; task answers and `/resume` carry a stored `idempotencyKey`. Manager messages and decisions have no idempotency in Cezar, so a lost answer is **never retried automatically** — the state is re-read instead.
- **No double posts**: every bot-initiated message goes through a durable outbox keyed per event (`notifications` table). Duplicate SSE frames, reconnect replays and restarts do not re-post; repeated errors re-alert only after `BOT_ALERT_COOLDOWN_MINUTES`; each channel is capped at `BOT_CHANNEL_MAX_PER_MINUTE`.
- `CEZAR_API_URL` must be loopback. No GitHub CLI/API writes, no shell features driven by Discord (server checks use a fixed `systemctl is-active` allowlist via `execFile`), no administrator permission, `allowedMentions: none`, secrets masked in logs and messages, local paths not sent.
- The bot never approves, answers or resumes on its own.

## Webhook roles (avoid duplicate notifications)

The existing Cezar webhook receiver *AI Team Notifications* (`discord.v1`, preset `all`, every task) posts `task.attention_required`, `task.review_ready`, `task.finished`, `task.failed`, `task.cancelled`. To avoid duplicates:

| Concern | Owner today | After switching |
| --- | --- | --- |
| Approval cards, questions, manager chat, server, usage, daily report | Bot | Bot |
| Task lifecycle notifications | **Webhook** (`BOT_TASK_NOTIFICATIONS=off`, default) | Bot (`=on`) — **narrow or disable the webhook's task events at the same time** (Cezar settings, operator approval) |
| Cezar outage | Bot (`#errors`; the webhook cannot report its own server being down) | Bot |

The `#manager` mirror also shows the manager's *important* watch notes (e.g. "needs you"), which can resemble a webhook attention message; it is a different channel and source.

## Setup

Requirements: Node.js ≥ 22.13 (built-in `node:sqlite`), Cezar 0.20.0 with managers enabled.

```bash
npm ci --include=dev
npm run check          # typecheck + tests + build
```

Configuration comes from the environment — see [`.env.example`](.env.example). On the home server the real values live in `~/.config/ai-team-discord-bot/credentials.env` (outside the repository, mode 600), loaded by systemd's `EnvironmentFile`. State is SQLite at `BOT_DB_PATH` (default `~/.local/state/ai-team-discord-bot/bot.db`, mode 600).

Deployment (release layout, systemd user unit, rollback), recovery behaviour and verification status: [`docs/operations.md`](docs/operations.md).

## Development

```
src/
  config.ts              env validation (zod), loopback-only Cezar URL, channel map, feature knobs
  log.ts                 JSON logger with secret masking
  db.ts                  SQLite: approvals, audit trail, kv
  cezar/                 0.20.0 contract subset, loopback client (+ generic CezarHttp), SSE stream
  approvals/             detection, verification, decision, reconcile (Phase 2)
  notify/                durable de-duplicating outbox, message splitting
  features/types.ts      module contract (commands, components, modals, SSE, start/stop)
  features/communication manager chat + mirror, questions (Phase 3)
  features/monitoring    projects/tasks, stop/resume, task notifications, outage alerts (Phase 4)
  features/operations    server checks, usage/agents, daily report + scheduler (Phase 5)
  usage-limits/          subscription usage collector (Codex / Claude Code / agy) + JSON CLI — no Discord/Cezar dependency
  discord/               access policy, rendering, command routing, gateway client
  app.ts                 approval runtime + SSE fan-out to modules
  main.ts                process entry point
test/                    unit, contract (fixtures shaped like the live API), integration (mock SSE/HTTP)
```
