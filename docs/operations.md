# Operations and recovery

## Example release layout

| Item | Location |
| --- | --- |
| Unit | `~/.config/systemd/user/ai-team-discord-bot.service` (example in [`deploy/ai-team-discord-bot.service`](../deploy/ai-team-discord-bot.service)) |
| Releases | `~/.local/share/ai-team-discord-bot/releases/<git sha>/` — a built copy (`dist/`, production `node_modules/`, `package.json`) |
| Running release | `~/.local/share/ai-team-discord-bot/current` → `releases/<sha>` (the unit's `WorkingDirectory`) |
| Node.js | Node.js ≥ 22.13 on the service PATH, or an absolute Node.js path in an operator-local `ExecStart` override |
| Environment | `~/.config/ai-team-discord-bot/credentials.env` (mode 600, never in Git), via `EnvironmentFile` |
| State | `~/.local/state/ai-team-discord-bot/bot.db` (+ `-wal`/`-shm`, mode 600) |
| Boot / logout | operators can enable linger and the user unit for startup and logout persistence |

The service runs from a release directory, **not** from the Git checkout `~/src/ai-team-discord-bot`, so work in the checkout or in Cezar worktrees never affects the running bot. It is independent of `cezar.service` (no `Requires=`/`After=` on it): the bot waits for Cezar at start-up and reconnects by itself. `cezar.service` and `ssh-agent.service` are not modified by this project.

## Deploy a release (operator, after the PR is merged)

```bash
git -C ~/src/ai-team-discord-bot fetch origin
sha=$(git -C ~/src/ai-team-discord-bot rev-parse origin/main)
rel=~/.local/share/ai-team-discord-bot/releases/$sha
git -C ~/src/ai-team-discord-bot worktree add --detach /tmp/bot-$sha "$sha"
(cd /tmp/bot-$sha && npm ci --include=dev && npm run check)
mkdir -p "$rel" && cp -r /tmp/bot-$sha/{dist,package.json,package-lock.json} "$rel"/
(cd "$rel" && npm ci --omit=dev)
git -C ~/src/ai-team-discord-bot worktree remove /tmp/bot-$sha
prev=$(readlink ~/.local/share/ai-team-discord-bot/current)
ln -sfn "$rel" ~/.local/share/ai-team-discord-bot/current
install -m 644 ~/src/ai-team-discord-bot/deploy/ai-team-discord-bot.service ~/.config/systemd/user/   # only if the unit changed
systemctl --user daemon-reload && systemctl --user restart ai-team-discord-bot
journalctl --user -u ai-team-discord-bot -n 50 -o cat
```

**Rollback:** `ln -sfn "$prev" ~/.local/share/ai-team-discord-bot/current && systemctl --user restart ai-team-discord-bot`. Check the monitoring migration notes below before rolling back to a previous monitoring build.

**Before enabling task notifications** (`BOT_TASK_NOTIFICATIONS=on` in the env file): narrow or disable the task events of the Cezar webhook in Cezar's settings in the same change, or every task event appears twice. This is a Cezar configuration change and needs operator approval.

## Logs

```bash
journalctl --user -u ai-team-discord-bot -f
journalctl --user -u ai-team-discord-bot -o cat | jq 'select(.level=="error" or .level=="warn")'
```

Each line is JSON: `time`, `level`, `msg`, `service`, `component` (`approvals`, `cezar-events`, `discord`, `notifier`, `manager`, `questions`, `monitoring` …), plus fields. Tokens are masked.

| Message | Meaning |
| --- | --- |
| `waiting for cezar manager` | Cezar down or manager not found; retried with backoff up to 60 s. Commands answer "연결 중". |
| `cezar event stream down; reconnecting` | SSE lost; backoff 1 s → 60 s; every module re-reads Cezar on reconnect. |
| `reconcile failed; will retry` | An approval re-read failed; the next reconcile retries. |
| `notification send failed; will retry on the next occurrence` | Discord refused a post; the key is released, not lost. |
| `notification dropped by channel rate limit` | More than `BOT_CHANNEL_MAX_PER_MINUTE` posts in a minute to one channel. |
| `decision outcome unknown` | An approval decision got no answer. **Not retried.** Reconcile shows the real status. |
| `feature module failed to start; continuing without it` | One module failed; approvals and the other modules keep running. |

## Exit codes

- `78` — invalid configuration (variable names printed, never values). `RestartPreventExitStatus=78` stops a crash loop; fix the env file.
- `1` — unexpected fatal error; systemd restarts it (`Restart=on-failure`, 10 s).

## Recovery behaviour

| Situation | Behaviour |
| --- | --- |
| Discord disconnect | discord.js resumes the gateway session. Failed card edits are repaired on the next change / reconcile; monitoring posts retry from the SQLite queue; other posts retry on a later event where applicable. |
| Cezar restart / outage | SSE drops → reconnect with backoff. On reconnect approvals reconcile; questions re-scan open asks and waiting tasks; the manager mirror back-fills at most 20 newer messages; task monitoring re-seeds state **silently** (transitions missed during the gap are not announced). An outage longer than 3 minutes posts one `#errors` alert and one recovery message. |
| Bot restart / reboot | SQLite keeps Discord message ids, claims, confirm tokens, run states, alert episodes, the mirror watermark and the last daily report date and pending monitoring notifications are retried. First ever start stores a watermark instead of dumping history. |
| Duplicate SSE frames | Ignored: approval statuses only move forward; every notification has a durable key. |
| Decided / answered on the web | The Discord approval card or question card closes and shows the result. |
| Lost answer (timeout, reset, 5xx) | Approval decisions and manager messages: not retried, state re-read. Task answers and `/resume`: safe to retry (same `idempotencyKey`). |
| Down at the report time | The daily report is sent once when the bot comes up later the same local day; not after midnight. |

Approval details (claims, leases, render versions) are unchanged from the first release: a claim is released only if it never reached the send reservation and its 5-minute lease expired; a possibly-sent decision is never reopened.

## Manual checks

```bash
curl -s http://127.0.0.1:4321/api/v1/health | jq .version                 # 0.20.0
curl -s http://127.0.0.1:4321/api/v1/workspace/managers | jq '.managers[] | {id,name,pendingActions,pendingQuestions}'
db=~/.local/state/ai-team-discord-bot/bot.db
sqlite3 $db "select action_id, project_id, pr_number, cezar_status, phase, close_reason from approvals order by seq desc limit 10;"
sqlite3 $db "select at, actor, event, detail from approval_audit order by id desc limit 20;"
sqlite3 $db "select dedup_key, state, suppressed, last_sent_at from notifications order by updated_at desc limit 20;"
```

## Verification status

| Check | Status |
| --- | --- |
| Approve in Discord → Cezar squash-merges, web card `done`, Discord card closed | **Verified live** (release check 2026-12-07) |
| Reject in Discord → web card `rejected`, buttons closed | **Verified live** |
| Bot restart with a pending card → card recovered, no duplicate post | **Verified live** |
| Approved on the Cezar web → Discord buttons closed | **Verified live** |
| Non-owner user / bot / other guild / unregistered channel refused (commands, buttons, selects, modals) | Automated tests only (mock interactions) — **not yet verified live** with a second Discord account |
| `/manager`, mirror, `#questions` answers (manager + task), `/stop` `/resume`, task notifications, `#server`, `#usage`, daily report | Automated tests; **live verification pending after deployment** |

Live checks still to do after this release is deployed (owner):

1. `/status`, `/help`, `/approvals` in any channel; `/manager message` and see the reply in `#manager` and on the web.
2. Ask the manager something that produces a question card; answer it from `#questions`; confirm the web card shows the answer and the manager continues.
3. `/server`, `/usage`, `/agents`, `/report`; check `#daily-report` after 22:00.
4. From a second account (or ask a trusted member): run a command and press a button → both refused.
5. Optional: switch task notifications on together with the webhook change (see above).

## Known limitations

- **Discord has no conditional edit.** A delayed stale edit can make a card look outdated until its next change; decisions are always re-read from Cezar, never from the card.
- **History window.** An approval decided while the bot was down is found only within the last `BOT_HISTORY_PAGES` × 100 manager messages.
- **Manager messages are not idempotent in Cezar.** `/manager message` is sent once; if the answer is lost, check `/manager history` before re-sending. Sending a message while a question is open closes every open question (Cezar behaviour) — the bot asks for `force:true` in that case.
- **runs-index** lists at most 200 tasks per project and has no runner field; `/task` reads the full record.
- `systemctl --user` checks need the user session bus (present under the systemd user service); otherwise those services show "확인 불가" and raise no alert.
- See the README for data the official API does not provide.

### 작업 알림의 재시작 복구와 대기열 이관

작업 및 경보 알림은 렌더링하고 비밀을 마스킹한 메시지 한 건과 고정 nonce를 SQLite에 저장한다. 예약 직후 종료되거나 전송 응답을 받지 못해도 같은 nonce로 다시 발송한다. 일시 실패와 채널 속도 제한은 최소 60초 뒤에 다시 시도한다. 발송 성공 기록이 있으면 해당 의도를 완료 처리한다.

Discord의 [Create Message](https://docs.discord.com/developers/resources/message#create-message)는 `enforce_nonce`를 사용할 때 같은 발신자의 최근 몇 분 내 동일 nonce를 중복 제거한다. Discord는 정확한 보존 시간을 명시하지 않는다. 장시간 중단이나 지연 뒤에는 알림 유실 방지를 우선해 같은 nonce로 계속 시도하므로 수신된 메시지가 중복될 수 있다. 이관 전 예약은 원래 요청에 사용된 nonce가 보존되지 않았으므로 첫 복구 시도부터 같은 한계가 있다. 토큰의 봇 계정이 바뀌어도 발신자 기준 중복 제거 범위가 달라진다.

모니터링 중복 제거 키는 안정적인 SHA-256 식별자로 저장한다. 기존 DB에서 경보 상태, 대기열, 발송 기록의 키를 한 트랜잭션에서 함께 바꾸며 회차, nonce와 발송 상태를 보존한다. 이전 모니터링 빌드에는 원문 키를 기대하는 버전이 있으므로 해당 빌드로 롤백할 때는 이관 전 백업을 사용한다.

기존 대기열은 시작 시 항목별 nonce를 부여하고 원문 레코드를 마스킹된 발송 데이터로 다시 쓴다. 대기 순서와 재시도 시각, 기존 발송 이력은 보존한다. 이관 중 SQLite `secure_delete`를 켜고 WAL 절단 체크포인트를 시도한다. 이관 전 백업, 스냅샷, 이미 해제된 페이지는 별도로 관리해야 한다. 읽기 연결이 열린 상태에서는 WAL 절단이 지연될 수 있다.
