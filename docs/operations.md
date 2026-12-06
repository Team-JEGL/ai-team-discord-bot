# Operations and recovery

## Logs

```bash
journalctl --user -u ai-team-discord-bot -f          # once installed as a user service
journalctl --user -u ai-team-discord-bot -o cat | jq 'select(.level=="error")'
```

Each line is JSON: `time`, `level`, `msg`, `service`, `component`, plus fields. Tokens are masked.

| Message | Meaning |
| --- | --- |
| `waiting for cezar manager` | Cezar is down or the manager is not found; retried with backoff up to 60 s. |
| `cezar event stream down; reconnecting` | SSE lost; backoff 1 s → 60 s; a full reconcile runs on reconnect. |
| `reconcile failed; will retry` | A pending/history read failed; next reconcile retries. |
| `posting approval card failed` | Discord unavailable; the card is re-posted by the next reconcile. |
| `decision outcome unknown` | The decision request got no answer. **Not retried.** The card closes; reconcile shows the real Cezar status. |

## Exit codes

- `78` — invalid configuration (variable names are printed, never values). The example unit sets `RestartPreventExitStatus=78` so systemd does not crash-loop.
- `1` — unexpected fatal error; systemd restarts it (`Restart=on-failure`).

## Recovery behaviour

| Situation | Behaviour |
| --- | --- |
| Discord disconnect | discord.js resumes the gateway session. Card edits that fail are retried on the next state change / reconcile. |
| Cezar restart | SSE drops → reconnect with backoff → reconcile reads pending + history and redraws every card that changed. |
| Bot restart / reboot | SQLite keeps the Discord message ids, so no duplicate posts. A claim left by a crashed process is released only if it never reached the send reservation and its 5-minute lease expired; a claim whose decision may have been sent is closed as "outcome unknown" and never reopened. Every Discord edit is recorded in SQLite before it is sent; a failed or unanswered edit, an edit overlapping another, or an edit left by a crashed process (after the 5-minute lease) leaves the card dirty, and reconcile redraws it from the stored state. |
| Card decided on the web | SSE `manager-message` or reconcile closes the Discord buttons and shows the result. |
| Duplicate SSE frames | Ignored: statuses only move forward; a claim is a single atomic SQLite update. |
| Decision answer lost (timeout, reset, 5xx) | Card closed, status `unknown`, no retry. Reconcile later shows `done`/`failed`/`rejected`, or "대기 중 (Discord 결정 불가)" if Cezar never applied it — decide on the web in that case. |
| Cezar restarted during a merge (`running`) | Cezar may settle the card as `failed`; the bot shows that and does not re-approve. Check the PR on GitHub/Cezar web. |

## Manual checks

```bash
curl -s http://127.0.0.1:4321/api/v1/health | jq .version                 # 0.20.0
curl -s http://127.0.0.1:4321/api/v1/workspace/managers | jq '.managers[] | {id,name,pendingActions}'
sqlite3 ~/.local/state/ai-team-discord-bot/bot.db \
  "select action_id, project_id, pr_number, cezar_status, phase, close_reason from approvals order by seq desc limit 10;"
sqlite3 ~/.local/state/ai-team-discord-bot/bot.db \
  "select at, actor, event, detail from approval_audit order by id desc limit 20;"
```

## Release verification (before enabling in production)

1. Run the bot against the real Cezar with a test PR whose card the manager proposes.
2. The owner approves in Discord. Confirm that the Cezar web card, the GitHub PR (squash-merged) and the Discord card agree.
3. Repeat with a rejection, with a card decided on the web first, and with a bot restart while a card is pending.
4. Confirm a non-owner account and another channel are refused.

## Known limitations

- **Discord has no conditional edit.** If Discord applies an edit after the client already timed out, and a later repair edit has succeeded in the meantime, the card can show the older state until the next state change. The bot never derives decisions from the Discord card (it always re-reads Cezar before deciding), so this can only make a card look stale, never cause a wrong decision; the next reconcile after any change redraws it.
- **History window.** A card decided while the bot was down is found only within the last `BOT_HISTORY_PAGES` × 100 manager messages; older ones are shown as "Cezar에서 원본 카드를 찾을 수 없습니다" and must be checked on the web.
- **Approval card contract.** Task links, change summaries and CI results are not part of the Cezar 0.20.0 approval card; the bot shows the PR link and the manager's reason, and reads CI/review from merge-state on 상세 보기 and before approval.
