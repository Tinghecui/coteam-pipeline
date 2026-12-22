# 0.1 engine contract

This file is the contract between the modules of the engine. It was ported from a
private pipeline that has merged several hundred unattended PRs; where this file is
silent, the behaviour of that pipeline is the reference. The port itself has only been
run by its test suite so far: not yet against the real GitHub API or the real agent CLI.

## Ground rules

- Node >= 20, ES modules, **no npm dependencies**. Tests use `node:test` and live in `test/<module>.test.mjs`.
- All logic lives under `cli/`. Workflow files only call `node cli/main.mjs <command>`.
- `cli/core/*` is pure: no network, no child processes, no `process.env`, no file reads
  except where a function takes text as an argument. Everything there is unit-tested.
- `cli/io/*` wraps `gh`, `git`, `claude`. `cli/roles/*` wires core + io into one command each.
- Code, comments, prompts, labels: English. Every user-visible string comes from a language
  pack in `cli/locales/` through `cli/core/text.mjs` (`language` in the config; English is the
  base pack, and its spec format is read whatever the language is).
- Nothing may name a specific repository, owner, product, stack or model vendor outside
  `presets/` and `docs/`.
- State lives in the user's GitHub: labels, hidden HTML marks in comments
  (`<!-- pipeline-<kind> {json} -->`, one line), and one branch `pipeline/ledger`
  holding `ledger.jsonl`.

## Config: `.coteam/pipeline.yml` in the user's repo

Parsed by `cli/core/yaml.mjs` (a small subset: maps, lists, scalars, inline lists,
quoted strings, comments). `cli/core/config.mjs` exports
`loadConfig(text, presetText) -> config` (deep-merge user over preset, validate,
throw one Error listing every problem) and `DEFAULTS`.

```yaml
version: 1
preset: startup
mode: record                 # off | record | on.  record = open PRs and review, never merge
base: main
owners: []                   # logins allowed to answer decisions; empty = repo admins/maintainers
stack:
  setup: ["npm ci"]          # run once in the executor's checkout before the agent starts
  test: "npm test"           # how to run tests (the agent may narrow it to files)
  check: ["npm run lint"]    # must pass before the PR is opened
  ui_paths: ["src/**/*.tsx", "src/**/*.css"]
models:
  executor: claude-opus-5-5
  reviewer: claude-opus-5-5
risk:
  forbidden: [".github/**", ".coteam/**", "CLAUDE.md", "AGENTS.md"]   # executor may not touch
  level3: ["**/auth/**", "**/migrations/**"]
  level2: []
  level1: []
  # anything else: level 0 by path; the reviewer may raise it
merge:
  method: squash             # squash | merge | rebase
  auto_max_level: 1          # levels <= this merge without a human once reviewed and CI is green
  default_after_hours: 24    # level-2 decisions take the recommended option after this long; 0 = wait forever
limits:
  max_parallel: 2            # executor runs at the same time
  max_rework: 4              # per PR, counted since the last human decision
  issue_max_runs: 5          # per issue or per row
  issue_max_usd: 20
  daily_usd: 30
  executor_minutes: 120
  reviewer_minutes: 20
labels:
  work: pipeline             # put on an issue = hand it to the pipeline
  # work_also: [ready]       # more labels that mean the same
  decide: "pipeline:decide"  # decision items
  approved: "pipeline:approved"   # owner puts it on a level-3 PR to release it
  redo: "pipeline:redo"
  followup: "pipeline:followup"
  level_prefix: "level:"
status_context: pipeline/review
branch_prefix: pipeline/
```

## Risk (`cli/core/policy.mjs`)

- `globRe(glob)`, `classifyPaths(config.risk, files)`, `forbiddenHits(config.risk, files)`,
  `pathLevel(config.risk, files) -> 0..3`.
- Final level of a PR = max(path level, reviewer level).
- A PR that touches a forbidden path is discarded by the executor before pushing.

## Work items

An issue carrying `labels.work` is work. If its body has a split table it is a **spec
issue**: one PR per row, in dependency order. Otherwise it is a **single task**: one PR.

Spec issue format (English headings, fixed in 0.1; see `docs/spec-format.md`):
`## Summary`, `## Requirement`, `## Acceptance criteria`, `## Decisions`,
`## Open questions` (must be empty or "none"), `## Out of scope`, `## Current state`,
`## PR split` (table: `#` | `What` | `Where` | `Depends on` | `How to verify`), `## Risks`.

`cli/core/spec.mjs`: `parseSpec(body) -> {sections, rows:[{n, what, where, deps:[n|{pr}], verify}], problems:[]}`,
`checkSpec(body) -> problems[]`, `specProgress(spec, {openPrs, closedPrs, comments}) -> {done, open, next, blocked, closed}`.

Branch: `<branch_prefix><issue>[-r<row>]-<slug>`. `rowOfBranch`, `issueOfBranch` in `cli/core/marks.mjs`.

## Marks (`cli/core/marks.mjs`)

One generic pair `mark(kind, obj) -> string` / `findMarks(kind, comments) -> [{...obj, at, by, id}]`,
JSON escaped so `-->` cannot close the comment early. Kinds used in 0.1:

| kind | where | meaning |
|---|---|---|
| `claim` | issue comment | an executor run took this issue/row; stale after 3 h; `released:true` when done |
| `row-done` | issue comment | row n merged as PR p |
| `row-closed` | issue comment | PR for row n closed unmerged; not redone unless `labels.redo` |
| `rework` | PR comment | a rework was dispatched for head sha (why, attempt) |
| `review` | PR comment | reviewer verdict for head sha: `{sha, verdict, level, by}` |
| `item` | decision issue body | `{kind, pr|issue, level, options:[{key,what,pros,cons,action,needsText}], recommend, due}` |
| `decision` | PR or issue comment | a human decision was applied: `{item, key, by, at}`; resets rework counts |

Plus helpers ported from the source: `activeClaims`, `reworks`, `reworkObsolete`,
`countSince` (rework and run counts start again after the latest `decision`).

Kinds added when the roles were wired together (who writes, who reads):

| kind | written by | where | read by | meaning |
|---|---|---|---|---|
| `claim` | fix | issue | tick, fix | as above; `{run, row, released?}` |
| `result` | fix | issue | tick | how a run that opened a PR or pushed nothing ended: `{outcome, row, run, pr?}`. The tick counts these when the ledger has fewer lines (the ledger is not being written) |
| `skip` | fix | issue (rework: PR) | tick | the executor did not start, or (`why: "unavailable"`, rework only) the agent could not be used: `{why, permanent, run, row, sha?, until?, other?}`. permanent = an owner is asked; otherwise the same run is dispatched again after 30 min or `until`. `why: "open_pr"` carries `other` (the PR that is open for the issue) and is one comment per such PR, renewed in place; the 30 min count from the comment's last edit |
| `rework` | tick, then fix | PR | tick, fix | tick: `{sha, attempt, why, send?}` (sent back; `send` = dispatch number when the same head is sent again). fix: `{sha, attempt, head, run, done: true}` or `{sha, attempt, run, failed: true, why}`. An attempt = one earlier head with any rework mark since the latest decision; both roles count that way |
| `review` | review | PR | tick, review, fix | a verdict `{sha, verdict, level, state, waits, ...}` or a review that did not run `{sha, failed: true, attempt, reason, unavailable?}` |
| `decision` | tick | PR (stuck items: issue) | tick, fix | `{item, key, by, how, action, sha?, row?, text?}` |
| `row-done`, `row-closed`, `finished` | tick | issue | tick, fix | spec progress; a single task is row 0 |
| `receipt`, `nudge` | tick | decision item | tick | the item was applied or closed / an answer needs a sentence |
| `refresh` | tick | decision item | people | the item was rewritten for new commits of its PR (the item's own `asked` time is what makes older answers not count) |
| `budget-wait` | tick | issue or PR | tick | said once per UTC day: this waits for the daily budget |

Whose marks count. Every role reads comments through `trustedComments(comments, authors)`:
a comment that carries a mark counts only when the pipeline's own account posted it
(`markAuthors(io.botLogin, PIPELINE_BOT)`). When that login is not known, marks are read
whoever wrote them, with one exception that is never relaxed: a `review` comment counts only
if the pipeline's commit status on that head names it (`believedReviews`: the reviewer sets
the status with the comment's address as `target_url`). Merging depends on the commit status
alone in both cases. Order of comments is `isAfter` (time, then comment id) for every role.

## Ledger (`cli/core/ledger.mjs`)

`ledger.jsonl`, one JSON object per line:
`{at, role: "executor"|"reviewer", issue, row, pr, run, outcome, turns, usd, model, merged?}`.
The line of an executor run that pushed also names the comments its prompt showed
(`comments: [{id, text, standing?}]`; `text` = the start of a digest of what the comment said;
`standing` = `"owner"` or `"decision"`, left out for anyone else's; no `comments` when there were
none): the issue's, and in a rework the decisions on the pull request. The reviewer is given
exactly those, as long as they still say the same, with the standing they had then
(`cli/roles/thread.mjs`).
Executor outcomes: `pr`, `rework`, `cannot_fix`, `forbidden`, `checks_failed`, `conflict`, `failed`,
`stale` (authorize.work: the issue changed or was handed over again before the push), `unavailable`. `unavailable` (and `skipped` / `dry`, for which no line is written today) never
count against an issue: `countedRuns(entries, {issue,row,since})` is the one count the tick and
the executor share. Reviewer outcomes: the verdict, `failed`, `unavailable`, `stale` (the spec of
its row froze while it ran). Ask outcomes: `answered`, `clarify`, `drafted`, `failed`, `unavailable`,
`stale` (the agent ran, the answer was not posted: the question changed or was settled meanwhile);
`stale` counts towards `limits.daily_runs` like any run that started the agent.
`parseLedger(text)`, `budget(entries, {issue,row,limits,now}) -> {ok, reason}`,
`claudeCooldown(entries, now)` (30 min after an "unavailable" outcome), `unavailableReason(msgs, {rc, stderr})`.

## Review decision (`cli/core/decide.mjs`)

Reviewer output schema (`prompts/reviewer.schema.json`):
`{verdict: "approve"|"reject"|"needs_human", level: 0..3, problems:[{kind:"logic"|"criteria"|"security"|"tests_missing", where, what}], followups:[{kind, what}], ask?, options?:[{what,pros,cons}], recommend?, summary}`.

Reject only for: logic that will go wrong, an acceptance criterion not met, a security
problem, or no tests for a behaviour change. Everything else goes to `followups`.

`reviewDecision({config, out, pathLevel}) -> {state: "success"|"failure"|"pending", level, waits: null|"owner", description}`:
- reject -> failure (tick dispatches a rework)
- approve and level <= auto_max_level -> success
- approve and level 2 -> pending, decision item opened, default after `default_after_hours`
- level 3 or needs_human -> pending, waits for owner, never defaults
- reviewer failed to run -> pending with reason; tick re-dispatches up to 3 times

`mergeable({config, pr, review, checks}) -> {ok, why}`: mode is `on`, not draft, head sha
equals reviewed sha, state success (or released by a `decision`), every check run and
status other than our own is completed and successful (none at all counts as green only
if the repo has no checks), no merge conflict.

"Our own" is the status `status_context` and the check runs of the pipeline's own jobs.
The dispatcher's caller workflow is started by `pull_request` events, so its check run
(`<caller job> / pipeline-tick`) sits on PR heads; a round that failed, was cancelled or is
still running is not CI. `OWN_CHECK` / `ciRuns(runs, context)` in `cli/core/decide.mjs` is
the one place that knows the job names (`pipeline-tick`, `pipeline-fix`,
`pipeline-review`, fixed in `.github/workflows/`); the tick's gather, `mergeable`, the
plan's failed-check rule, the executor's rework feedback and the doctor all go through it.

## Tick (`cli/core/plan.mjs`, `cli/roles/tick.mjs`)

`planTick(state, config, now) -> plan` is pure. `state` = open work issues with comments,
open and recently closed PRs on `branch_prefix` with comments/statuses/checks, decision
items, ledger entries, running workflow runs. `plan` = lists of actions:
`dispatchFix[{issue,row}]`, `dispatchRework[{pr,why}]`, `dispatchReview[{pr}]`, `merge[{pr}]`,
`openItems[...]`, `applyAnswers[{item,key,text,by}]`, `applyDefaults[{item}]`, `markRows[...]`,
`closeIssues[...]`, `notes[]`. `tick.mjs` gathers state, calls `planTick`, executes the
plan (or prints it with `--dry`). In `mode: record` it executes everything except
`merge` and `applyDefaults`.

A person's own PR for a work issue: `state.otherPrs` holds every open PR that is not the
pipeline's (same list call, title and body only). If one of them names the issue with a
closing keyword in its body or title (`Fixes #n`, `Closes #n`, `Resolves #n`;
`marks.takesIssue`, the test the executor's precheck uses too), a person has taken the
issue: no executor is dispatched for it and nothing is asked while that PR is open, and the
round's notes say so in one line. The issue's timeline (cross-references) is not read: it
would cost one more call per issue per round and say nothing a closing keyword does not.

Only comments by `owners` (or, if empty, users with admin/maintain permission) count as answers.
An answer is a comment on the decision item starting with an option letter (`A`, `B: text`).

## Roles

- `fix`: precheck (budget, claim, cooldown) -> claim -> work order | checkout base, new
  branch -> run `stack.setup` -> run `claude -p` with the executor prompt, tools
  unrestricted, **no GitHub token in its environment** -> validate structured output
  (`prompts/executor.schema.json`) -> forbidden-path check -> run `stack.check` -> hand the
  tree over | check the tree again, commit, push with the bot token, open PR (draft if path
  level is 3) -> ledger line -> release claim. Rework mode: same on the existing branch.
  The bars are the job boundaries, see "Three jobs" below.
- `review`: fetch the PR merge ref, path level, prompt | check the merge commit out
  read-only -> run `claude -p` with read-only tools | `reviewDecision` -> post the `review`
  mark comment, commit status, level label -> ledger line.
- `tick`: above.
- `doctor [--fix]`: `cli/roles/doctor.mjs`, the installation check (config, labels, the
  three caller workflows, secret and variable names, what the token can read and may
  write, CI, branch protection). Read-only; `--fix` creates missing labels. It is the one
  role whose io is built with `makeIo({ tolerateConfig: true })`.
- `spec check <file|issue>`, `app-token <app-id> <owner/repo>` (PEM on stdin).

## Not in 0.1

Red-check, responder and rule learning, follow-up digest, acceptance on preview URLs,
project boards, a second reviewer model, conflict auto-merge without the agent (a rework with a conflict leaves it to the agent and records a real merge commit), languages other than English and Simplified Chinese.

## Three jobs (added in `v0.2.0`)

Isolation of the agent from the bot's credentials. In `v0.1.0` the agent ran in the same
job and as the same OS user as the engine, which holds the App's private key; on
GitHub-hosted runners that user has passwordless sudo, so an agent that was
prompt-injected and actively digs could reach the key. The two ways out were a separate
job, or a separate unprivileged OS user on the same machine; with sudo open to everyone on
the hosted runners only the first protects anything, so that is what was built.

`fix` and `review` are three functions each, and `.github/workflows/{fix,review}.yml` run
each in a job of its own (`cli/core/handoff.mjs` holds what is shared):

```
prepare(opts, io)                 -> { go: false, result } | { go: true, order }
agent(order, io, { bundle })      -> result                 (review: agent(order, io))
publish(order, result, io, { bundle }) -> what run() returns (review: publish(order, result, io))
run(opts, io)                     = the three in one process, handing over JSON text and a bundle file
```

| job | holds | runs | may not |
|---|---|---|---|
| `prepare` | App key | engine, git (history only: fetch, rev-parse, merge-base, merge-tree) | start the agent, check out or run the repository |
| `agent` | model key, `GITHUB_TOKEN` with `contents: read` | `stack.setup`, the agent, `stack.check` | be given `PIPELINE_APP_KEY` |
| `publish` | App key | engine, git in a bare repository of its own | start the agent, check out or run anything it was handed |

What crosses:

- **engine_sha** (a job output of `prepare`): the commit of the engine it ran. The other two
  jobs check that commit out, so a moving `engine_ref` cannot give one run two engines.
- **order** (`order.json`, prepare -> agent and publish): the numbers, the commits to start
  from, the claim, the prompt. An artifact, so replaceable by any job of the run:
  `prepare` writes `order_sha256` to its job outputs and `publish` opens the file only
  with that digest (`openOrder`). The agent's job reads it unchecked; what it does with a
  wrong order is its own problem.
- **result** (`result.json`, agent -> publish): it names the order it was made for
  (`orderId`, the same digest), and `publish` takes no other: a run that is started again
  still has the artifacts of its earlier attempt, and a tree made on an older base must not
  be committed on a newer one. `cleanResult` keeps `order`, `outcome`, `why`,
  `reason`, `detail`, `error`, `rc`, `output`, `usage`, each of its type and cut to
  length; `cleanUsage` keeps numbers, model names and a known outage reason. Whatever the
  file says about pull requests, files, shas or levels is dropped: those come from the
  order and from git.
- **bundle** (`change.bundle`, executor only): one ref, `refs/pipeline/out`, whose commit
  is a carrier. `publish` fetches it into a bare repository, takes `^{tree}` and nothing
  else, takes that through `read-tree` and `write-tree` (it must come back as itself: no
  `.git` entry, no malformed tree; git before 2.46 does not fsck a bundle on fetch, so
  `transfer.fsckObjects` alone is not relied on), runs `treeProblem` on it (forbidden paths, an unresolved
  conflict, a base change thrown away, no change at all), and makes the commits with
  `commit-tree`:

  | `order.shape` | commits made by publish |
  |---|---|
  | `new` | tree on `baseSha` |
  | `plain` (rework, branch contains the base) | tree on the PR head |
  | `merge` (rework, base merges cleanly) | `merge-tree` of head and base as a merge commit, then the tree on it |
  | `conflict` (rework, the agent resolved it) | tree with two parents: the PR head and `baseSha` |

  The push is never forced, so a branch that moved in the meantime refuses it.

The executor outcomes the agent's job may report are `staged`, `skipped` (only
`head_moved`, only in a rework), `unavailable` (only with a known reason in `usage`),
`cannot_fix`, `forbidden`, `checks_failed`, `conflict`, `failed`. Anything else, or no
result at all (the job was cancelled or timed out; `publish` runs with `always()`), is the
outcome `failed`. `pr` and `rework` exist only as `publish`'s own conclusion.

Not checkable from outside, and said so in docs/install.md, "Threat model and known gaps":
that `stack.check` passed, and the usage figures.

## Status board, own machines, subscriptions (added in `v0.3.0`)

- **Board.** `plan()` also returns `board` (one entry per open pipeline pull request and
  per work issue: `{ pr?, issue, row, state, text, inPr? }`, state one of `working`,
  `queued`, `checks`, `owner`, `stuck`, `merging`, `idle`), `held` (why nothing new is
  handed out, or empty) and `runsToday`. `core/board.mjs` renders it; the tick writes it to
  the lowest open issue labelled `labels.board` that the pipeline's own login opened,
  creates one if there is none, and rewrites it only when the text before the notes and
  the footer changed. `main.mjs status` prints the same and writes nothing. `board: false`
  turns it off.
- **`limits.daily_runs`.** Executor and reviewer runs today (ledger entries that are an
  attempt), 0 = no limit. Checked with `daily_usd` in `budget()`.
- **The agent's job on any runner.** `fix.yml` and `review.yml` take `agent_runs_on`
  (a label, or a JSON list); the callers pass the variable `PIPELINE_AGENT_RUNS_ON`.
  `prepare` and `publish` stay on `ubuntu-latest`. On a self-hosted runner the workflow
  installs nothing: the machine's `claude` (or `PIPELINE_CLAUDE_BIN`) is used.
- **Machine check.** `io/machine.mjs` runs at the start of the agent part, before any of
  the repository's code: it refuses a self-hosted runner for a public repository (unless
  `self_hosted.allow_public`) and a missing or too old CLI. A refusal is the outcome
  `unavailable` with the reason `runner`: cooldown, not charged to the issue.
  `doctor --runner [--try]` is the same check plus a look for credentials on the machine,
  run by a person on it.
- **Credentials.** `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` are both optional
  secrets; the first wins when both are set; with neither, the CLI's own login on the
  machine. Empty values are not passed to the agent.

## Agent CLIs (added in `v0.4.0`)

- **Adapters.** `io/agent.mjs` runs an agent CLI (own session, time limit, prompt on stdin,
  leftovers killed) and filters its environment: every CLI's credential variables
  (`ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `CODEX_*`) are removed except its own. What
  differs is an adapter, `io/claude.mjs` or `io/codex.mjs` (registry: `io/agents.mjs`):
  `args`, `result(raw, { rc, stderr, last, now, model })`, `keepEnv`, `credentialEnv`,
  `prepare` (files to write first), `scratch`. `io.agent({ cli, ...opts })` picks one;
  `io.machineProblem(cli)` checks that CLI's version.
- **Codex.** `codex exec --json --ephemeral --output-schema F --output-last-message F -`.
  Our schemas leave fields out of `required`; Codex's API wants all of them, so
  `strictSchema` makes those nullable and `stripNulls` removes the nulls from the answer.
  Usage is tokens (`usd: 0`). Outage: the text of `turn.failed` / `error` events (or
  stderr) through `ledger.unavailableFromText`; a reset time from "try again in/at". The
  executor runs without Codex's sandbox; the reviewer in its read-only sandbox when
  `codex sandbox -- echo` works on the machine, without it otherwise (logged).
- **Config.** `agents: { executor, reviewer }` (`claude` | `codex`), `review.independent`
  (refuse one CLI on both sides). A preset's model for a role the user's file moves to
  another CLI is dropped; a Claude model name given for Codex is a config error.
- **Order and ledger.** `prepare` puts the CLI in the order (`cli`) and in its job outputs
  (`agent_cli`, which picks the install step on GitHub's machines). Ledger lines carry
  `agent`; a line without it is Claude Code's. `ledger.agentCooldown(entries, now, cli)`:
  the tick holds new work and reworks on the executor's CLI's cooldown, reviews on the
  reviewer's.

## Fit for a repository with its own ways (added in `v0.5.0`)

Found by putting the engine on a repository whose CI runs in a mirror and reports back as
commit statuses, and whose risky code sits inside large files. All of it is configuration;
nothing names that repository.

- **`ci.base_checks`**: exact names of checks or statuses that follow the base branch (a
  gate red on every PR while the base is red). `failedCheck` (plan) and the executor's
  feedback skip them; `mergeable` still waits for them and says so (`baseCheckFailed`).
- **Job logs in the rework feedback** (`cli/core/ci-log.mjs`): a check run's `details_url`
  or a status's `target_url` that is a GitHub Actions run or job, of this repository or of one
  in `ci.log_repos`, is read with the bot's token (`gh.text`); the end of each failed job's log, cut at the last error,
  at most three jobs. A log that cannot be read leaves the link and a line saying so.
- **Diff rules** (`cli/core/policy.mjs`): an entry of `risk.levelN` may be
  `{ paths, diff_matches, when, why }` with `diff_matches`, `when: added` or both.
  `withPatches` asks for the diff of the files a `diff_matches` rule covers (review prepare:
  of the merge it measured; executor publish: base..head) and keeps the file's status; a
  diff that cannot be read is a hit. `when: added` holds for status `A`; a file whose status
  is not given is a hit. Forbidden paths stay globs only.
- **`risk.forbidden_except_new`**: files with status `A` under it are not forbidden hits.
  Never under `ALWAYS_FORBIDDEN`. `treeProblem`, `land` and review prepare read
  `--name-status` through `nameStatus`, which refuses a record it cannot read whole.
- **Codex endpoint** (`cli/io/codex.mjs`): `OPENAI_BASE_URL` becomes `-c openai_base_url=...` (the CLI ignores the variable).
- **Runners per role**: the callers pass `vars.PIPELINE_EXECUTOR_RUNS_ON ||
  vars.PIPELINE_AGENT_RUNS_ON` (reviewer likewise). The doctor validates each and asks for a
  CLI's secret unless every role that runs it is on a machine of the team's own.

## Merge and after (added in `v0.6.0`)

Everything here is off by default; with the defaults a round plans what `v0.5.x` planned.

- **`merge.require_up_to_date`** (`cli/core/uptodate.mjs`, `plan.mjs` `evalPr`): the tick
  reads `compare/<base>...<head>` for `behind_by`. A PR that would be merged but is behind
  gets an `update` mark (`{ sha, behind }`) and `PUT pulls/{n}/update-branch` with
  `expected_head_sha` (list `update`, after `merge`; mode `on` only). One request per head
  per `UPDATE_RETRY_MS` (30 minutes); after two with no new commit the board says a person
  has to (GitHub refuses, for one, when the base changed a workflow file: the App has no
  Workflows permission). `behind_by` that cannot be read holds the merge.
- **Carry-over.** When the newest believed review is of an earlier commit R, the gather
  checks the head H: a merge commit with parents `[R, X]` where X is in the base's history
  (`compare/X...<base>` is `identical` or `ahead`; any other branch merged in is new code),
  `compare/R...H` (what the base
  brought in) shares no file with `compare/X...R` (the PR as reviewed), and `compare/X...H`
  has the same files with the same blobs. Then the plan (list `carry`, before `merge`)
  writes a `review` mark for H copied from R's with `carried: R` and the state of R's
  status, and sets the status on H with `target_url` = that comment (step option
  `link: "comment"`), so it is believed with or without the bot's login. Otherwise the
  head is reviewed again and a note says why. A carried mark whose status did not get set
  has the status set again before anything merges. CI runs again on H anyway, and `mergeable`
  waits for it. Rejected: comparing only file names (a conflict resolved by hand changes
  content without changing names); re-reviewing every update (one model run per merge
  of anything into the base).
- **`issues.on_merge: verify`**: single-task PRs say `Refs #N` (PR body and commit),
  never a closing keyword. Where the plan would close the issue it writes a `finished`
  mark with `verify: true` and then adds `labels.verify`; the work label stays. A finished
  issue without the label is labelled again unless the issue's events show a person took
  the label off after the mark (then it is handed back). Issues carrying both labels are left out of the work list and shown in the board
  group "Merged, waiting for verification". The owner closes the issue, or removes the
  label to hand it back: a single task is then dispatched again (the merged PR is on record,
  as for a reopened issue); a spec issue whose rows are all merged waits for a new row.
  A row merged after the newest such mark (a new row, or a label that did not get on) is
  labelled again. Merged PRs of spec rows and verified issues never carry a closing keyword:
  the executor's own text has `Fixes #N` turned into `Refs #N` (`marks.noClosing`). A
  `#N` dependency of a spec row waits until the owner closes `#N`.
  Rejected: removing the work label (a failed half-step would lose the issue from every list).
- **Release tracking** (`cli/core/release.mjs`, gather in `tick.mjs`): `release.track`
  (default `""`; `<prefix>*` when `release.tag` is on) is a tag pattern. The gather lists
  `git/matching-refs/tags/<fixed part>`, takes the highest version among matching tags
  (tags without `x.y.z` at the end are ignored) and, for every merged PR in `closedPrs`
  (now with `merge_commit_sha`), compares `<tag>...<merge commit>`: `behind` / `identical`
  = contained. A tag whose commit is more than an hour older than the merge is not compared.
  PRs already labelled `labels.released` are not compared; their `released` mark gives the
  version. The plan (list `released`) labels and marks a contained PR, and the board has
  "Merged, waiting for a release" and "Released (last 7 days)". The tick caller also runs
  on `release: published`.
- **`release.tag`** (list `release`, after `closeIssues`; mode `on` only): every merged PR
  no release contains goes into one release per round: `POST releases` with
  `<prefix><next>` on the newest of their merge commits, then each PR is labelled and
  marked (in verify mode the issue is told the version). A `release-try` mark on the newest
  PR goes first; after `RELEASE_TRIES` (2) for the same tag with no such tag appearing, the
  board asks a person. `release.tag` with a `track` that does not match `<prefix>1.2.3` is a
  config error (it would make the same tag every round). Patch by default;
  `labels.release_minor` / `release_major` on a PR or its open issue (copied to the PR while
  it is open, since the issue may be closed by the time of the release) raise more. No release
  yet: `0.1.0`. Idempotent through the tag itself: next round the new tag contains them.
  One release per round, not per PR: the merges of a round land together. Rejected:
  commit-message conventions for the bump (the executor writes those messages).

## Answers in plain words, screenshots (added in `v0.7.0`)

Both off by default.

- **`answers.agent`** (`cli/core/answers.mjs`, `cli/roles/answer.mjs`, `answer.yml` and
  the `pipeline-answer.yml` caller): in `answerOf` (plan), the newest owner comment on an
  open item that is not an option letter is, with the option on, sent to the answerer: an
  `interpret` mark (`{ comment }`) on the item, then a dispatch (list `interpret`, held by
  the daily budget and the reviewer's cooldown). The answerer runs in three jobs like the
  reviewer, on the reviewer's CLI, model, time limit and runner, with read-only tools in an
  empty directory. Its output (schema `prompts/answerer.schema.json`) may only be `choose`
  (an option key of the item; `text` = the owner's instructions for an option that takes a
  sentence), `new_issue` (publish opens a plain issue, no labels) or `ask`. Publish
  validates it against the options in the sealed order, strips marks and mentions, and
  posts an `interpreted` mark with the reading. The tick applies a `choose` reading as the
  owner's answer `apply_after_minutes` after it was posted, unless an owner wrote on the
  item since (their newer words are read first, newest-first, as always). `ask`,
  `new_issue` and a failed reading wait for the owner. A reading not back within the
  reviewer's limit plus 30 minutes is not asked for again. Ledger role `answerer`: counts
  towards the daily runs and spend. The prepare job checks again that an owner wrote the
  comment (config.owners, else admin/maintain on the repository). While an owner's words are
  to be read, being read, read and not due, or read as no option, the item's default
  (`default_after_hours`) is not applied: the owner has spoken. A reading lost is said once
  on the item, as a failed `interpreted` mark. `apply_after_minutes` is at least 5: the item
  quotes the pull request and its review, which can steer the reading.
  Rejected: letting the agent apply its reading at once (a wrong reading would merge);
  free-form actions (anything beyond choosing among the item's options needs a person).
- **`stack.preview`** (`cli/core/previews.mjs`, `cli/roles/preview-store.mjs`): a shell
  line the executor's agent job runs after the checks, once the tree is in the bundle, only
  when the change (the tree against the base commit) touches `stack.ui_paths`, with
  `PIPELINE_PREVIEW_DIR` set to an empty directory outside the checkout and the same
  environment as `stack.check`. The plain files it leaves there ride in the result as
  `previews: [{ name, b64 }]`; `cleanResult` keeps only what `cleanPreviews` believes: PNG,
  JPEG, GIF or WebP by their first bytes, at most 6, 1 MB each, 2 MB in all, renamed
  `<n>-<plain stem>.<kind>`. A failing command, or nothing usable, costs the screenshots and
  never the change. The publishing job writes them through the Git Data API (blobs, a tree on
  top of the branch's, a commit, a ref update that is not forced and is tried once more) to
  `pr-<n>/<head 12>/` on `<branch_prefix>previews`, a branch that shares no history with the
  code, and adds a "Screenshots" section to the pull request's description (links to
  `blob/<branch>/<path>?raw=true`, which GitHub shows to anyone who can read the
  repository). The reviewer's prepare job loads the head's folder (or the folder the
  description links, after the branch was brought up to date), checks the images again and
  puts them in the sealed order; the agent job writes them into `.pipeline-previews/` of the
  checkout and the prompt names them. The tick reads the branch's top folders and, list
  `prune`, writes the branch anew as one commit without parents without the folders of pull
  requests that are not open and were not closed in the last `PRUNE_DAYS` (7); nothing left,
  the branch is deleted. The folders are read first in `gather`, before the pull requests, so
  every folder seen belongs to a pull request in the lists. A screenshot saved between the
  prune step's own read and its write is lost (the link in its description breaks until the
  next rework); so are those of a pull request closed lately that fell off the 300 closed
  pull requests the tick reads.
  Rejected: committing the images to the pull request's branch (they would be merged);
  uploading them as issue attachments (no API for it); Actions artifacts (they need a login
  to see and expire on their own schedule); keeping the branch's history (every clone would
  carry every screenshot ever taken).

## Roles and io (added after the core landed)

Every role is `cli/roles/<name>.mjs` exporting `async function run(opts, io) -> {ok, ...}`
(`fix` and `review` also export the three parts `run` is made of, see "Three jobs").
A role never imports `node:child_process`, never reads `process.env` and never calls
`Date.now()`: everything outside comes through `io`, so tests pass a fake.

```
io = {
  env,                      // plain object (process.env in production)
  now(),                    // Date
  log(line),                // one line to the job log
  gh,                       // cli/io/gh.mjs makeGh(): get, list, post, patch, put, del, graphql, dispatch(workflow, ref, inputs)
  makeGit({cwd}),           // cli/io/git.mjs: git, try, remote, tryRemote  (token already bound)
  proc: {run, must, shell}, // cli/io/proc.mjs
  fs: {read(path), write(path, text), exists(path), mkdtemp(prefix)},
  claude(opts),             // cli/io/claude.mjs runClaude, below
  ledger: {read() -> entries[], append(entry)},   // cli/io/ledger-io.mjs, branch pipeline/ledger
  home,                     // absolute path of this engine's checkout (prompts/, presets/)
  repoDir,                  // absolute path of the user's repo checkout (cwd)
  config,                   // loaded and validated .coteam/pipeline.yml (always read from the base branch, never from a PR head).
                            // A config that does not load is an error in makeIo for every role but the doctor, whose io
                            // has config = null and configError = the reason
  tokenPermissions,         // what the bot token may do, as GitHub reported it when an app's token was minted
                            // ({contents: "write", ...}); null for a plain token. Read by the doctor
  botLogin,                 // the login(s) whose marks are believed, comma separated; "" = not known. cli/io/real.mjs
                            // works it out on first use: the account the token writes as ("<app-slug>[bot]" for an
                            // app's token, read with GET /app when the token is minted; else the token's user,
                            // GET /user), preceded by whatever PIPELINE_BOT names. PIPELINE_BOT is optional: it can
                            // add logins and stands in when the account cannot be found; it cannot take the real
                            // one out. (The tick caller template also uses the variable to skip the bot's own events.)
}
```

`runClaude({tag, prompt, cwd, model, minutes, schema, tools: "all"|"readonly", maxTurns}) ->
{ok, output /* structured output or null */, usage: {turns, usd, models, unavailable?, resets_at?}, rc, rawPath}`.
It runs `claude -p --output-format stream-json` in its own session, kills leftovers when
it ends, and passes the agent **only** the model credential: every `GITHUB_*`, `ACTIONS_*`,
`GH_*`, `PIPELINE_*` variable is removed from its environment.

Environment in CI: `GITHUB_REPOSITORY`; the bot token as `PIPELINE_TOKEN`, or
`PIPELINE_APP_ID` + `PIPELINE_APP_KEY` from which `cli/io/real.mjs` mints one (installation
token for this repository only, renewed after 40 minutes); `ANTHROPIC_API_KEY` (or
`CLAUDE_CODE_OAUTH_TOKEN`).

No code from disk after the agent. The agent runs as the engine's OS user and can rewrite
the engine's checkout, so nothing under `cli/` may be loaded once a role has started:
`cli/main.mjs` imports every module statically, no module uses a dynamic `import()`, and
the token renewal runs `node --input-type=module -e <text>` where the text is
`cli/io/app-token.mjs` as read when `cli/io/real.mjs` was loaded (the request and the PEM go
in on stdin). `cli/io/app-token.mjs` therefore imports Node built-ins only.
`test/main.test.mjs` checks all of this. Prompts, schemas and presets are text and are read
before the agent starts.

Workflows in the user's repo that the tick dispatches: `pipeline-fix.yml`
(inputs `issue`, `row`, `pr`), `pipeline-review.yml` (input `pr`). The tick itself is
`pipeline-tick.yml`. The run title (`run-name`) of a fix run must carry `#<issue>` (and
`#<pr>` for a rework), that of a review run `#<pr>`: the tick tells from it what a run is for.

Decision items (`cli/core/items.mjs`): kinds `pr-ask` (level 2: A = the reviewer's
recommended option … last = close the PR), `pr-release` (level 3 or needs_human:
A = release as is, B = rework with the text after `B:`, C = close), `stuck`
(the executor gave up or ran out of budget: A = try again, counts restart; B = drop,
remove the work label). `renderItem`, `parseItem`, `parseAnswer(comment, item)`.
An open `stuck` item whose issue is open without the work label is paused, not stale
(`state.pausedIssues`, since v0.7.1): it is kept, its answers are not read, and it says so
once (`paused` mark). Closing it there would mean "asked before" once the label is back.
