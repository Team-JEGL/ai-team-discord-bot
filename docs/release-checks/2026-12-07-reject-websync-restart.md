# Release check — reject path, web-first sync, restart with a live card (2026-12-07)

Harmless test change (this file only; no runtime effect). It exercises the three production paths not yet verified by PR #2.
Card proposals are made by the existing Cezar manager; decisions are made by the user. Nobody merges this PR on GitHub directly.

Evidence sources used below:

- **Bot log**: `journalctl --user -u ai-team-discord-bot -o cat | grep <actionId>`
- **Bot SQLite** (read-only): `~/.local/state/ai-team-discord-bot/bot.db`, tables `approvals` and `approval_audit` filtered by `action_id`
- **Cezar**: `GET /api/v1/workspace/managers/<managerId>/messages` → the action card's `status` / `result`
- **GitHub**: PR state, head SHA and merge commit

## Card A — reject in Discord

1. Manager: `cez-manager merge --project ai-team-discord-bot <PR> --method squash` → card A.
2. User (Discord `#approvals`): press **거절** on card A.

Pass:

- Log: `approval card posted` then `approval decision requested op=reject` and `approval decision outcome kind=applied` for card A.
- SQLite: `cezar_status=rejected`, `phase=closed`, `decision=reject`; audit `seen → claim reject → decision-sent reject → … → decision-result rejected`; `render_version = rendered_version`.
- Cezar: card A `status=rejected`, `result=Rejected`.
- GitHub: PR still **OPEN**, head unchanged, no merge commit.
- Discord: card A shows "거절됨", approve/reject buttons disabled.

## Card B — restart while pending, then decide on the web

3. Manager: propose again for the same head → card B. Wait until card B is visible in Discord.
4. Operator: `systemctl --user restart ai-team-discord-bot` while card B is pending.

Pass (restart recovery):

- Log after restart: `discord gateway ready`, `using existing cezar manager`, `cezar event stream connected`, `guild slash commands registered count=2`, and **no second** `approval card posted` for card B.
- SQLite: still exactly one row for card B, `phase=open`, the same Discord message (not re-posted), `cezar_status=pending`; audit has a single `seen` for card B.
- Discord: the original card B message still has enabled buttons.

5. User (**Cezar web**, not Discord): decide card B on the web (approve; this merges the test PR with squash).

Pass (web-first sync):

- Log: **no** `approval decision requested` for card B (the decision did not come from Discord).
- SQLite: `cezar_status=done`, `phase=closed`, `close_reason=decided-elsewhere`, `decision` and `decided_by` empty; audit has `status pending->running` and/or `running->done` from `cezar`, no `claim` / `decision-sent`.
- Cezar: card B `status=done`, `result=Merged #<PR>`.
- GitHub: PR **MERGED** with squash; merge commit parent = main at proposal time.
- Discord: card B shows "승인됨 · 병합 완료", buttons disabled, without any Discord click.

## Optional — access refusal

- Another Discord account (or the owner in a channel other than `#approvals`) presses a card button → ephemeral refusal; log `approval button refused`; no `claim` in SQLite.
