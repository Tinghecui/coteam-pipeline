## PR split

| # | What | Where | Depends on | How to verify |
| --- | --- | --- | --- | --- |
| 1 | Server: store the switch | `src/server/account.js` | none | test stores_draft_switch; criterion 1 |
| 2 | Sync: keep a draft local while the switch is off | `src/sync/drafts.js` | 1 | test keeps_draft_local; criterion 2 |
