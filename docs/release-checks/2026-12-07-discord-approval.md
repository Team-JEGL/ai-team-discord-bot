# Release check — Discord approval flow (2026-12-07)

Harmless test change used to verify the approval MVP in production:

1. The existing Cezar manager proposes a `merge-pr` card (squash) for this PR.
2. The owner **rejects** it in Discord `#approvals` → the Cezar web card shows `rejected`, the Discord buttons close.
3. The manager proposes a new card for the same HEAD.
4. The owner **approves** it in Discord → Cezar squash-merges the PR, the web card shows `done`, the Discord card shows "승인됨 · 병합 완료".

This file has no runtime effect.
