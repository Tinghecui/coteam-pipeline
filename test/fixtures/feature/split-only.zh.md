## PR 拆分

| # | 做什么 | 改哪里 | 要先做完 | 怎么验证 |
| --- | --- | --- | --- | --- |
| 1 | 后端存开关 | `src/server/account.js` | 无 | 测试 stores_draft_switch；完成标准 1 |
| 2 | 开关关着时草稿只留在本机 | `src/sync/drafts.js` | 1 | 测试 keeps_draft_local；完成标准 2 |
