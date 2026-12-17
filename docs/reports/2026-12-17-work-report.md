# Work report: 2026-12-15 to 2026-12-17

## Summary

- Eight pull requests merged, #19 to #26: 71 files, +7305 / −175 since `229563e`. `main` is now `cac16b3`.
- New in this round:
  - two front doors, ask a question and request a feature;
  - checks on who may hand work over;
  - review of pull requests that people open;
  - writer and reviewer kept independent by model.
- **Every new behaviour is off by default.**
- The v0.8.0 candidate is merged but **not tagged**: the demonstration repository has to run it first.
- Tests:
  - CI on Linux, Node 20 and 22: green.
  - `npm test`: 653 tests. Seven fail on Windows; they failed there before this work, and none of them is new.

## What was added

| Area | What it does | PR |
|---|---|---|
| Ask | The `ask` role answers a question about the code. It is read-only, cites `file:line`, and allows follow-ups. It answers once per label event. | [#22](https://github.com/Tinghecui/coteam-pipeline/pull/22) |
| Feature requests | `feature` drafts a request into a separate spec issue, asking one question per round while information is missing. An owner's approval locks the spec text; if the text changes or the label is removed during a run, the run stops. | [#25](https://github.com/Tinghecui/coteam-pipeline/pull/25) |
| Who hands work over | `authorize.work.strict`: only a work label from an owner or a listed person hands an issue over. The run is held to the issue as it was at that moment. | [#21](https://github.com/Tinghecui/coteam-pipeline/pull/21) |
| Review of people's PRs | `review.people`: pull requests that people open are reviewed as well, and the result becomes their commit status. Whether a rejection blocks merging is a separate switch, off by default. | [#23](https://github.com/Tinghecui/coteam-pipeline/pull/23) |
| Writer/reviewer independence | `models.strict`: writer and reviewer are judged independent by the models they are expected to run, not by CLI name. | [#24](https://github.com/Tinghecui/coteam-pipeline/pull/24) |
| Risk rules | Rules can say `when: added`, so they apply only to files the change adds. | [#20](https://github.com/Tinghecui/coteam-pipeline/pull/20) |
| Outside review | The stack was reviewed by a second model. Each finding was reproduced before it was fixed. Five were confirmed and fixed, among them: ask claims bound to the run, review on a frozen spec, and the writer's model bound to the head commit. | [#26](https://github.com/Tinghecui/coteam-pipeline/pull/26) |
| Release | v0.8.0 candidate: one version everywhere, with a test that keeps it so. The ask caller template is on v0.8.0 too, and the install guide names the optional ask and answer callers. | [#19](https://github.com/Tinghecui/coteam-pipeline/pull/19) |

## How it was checked

- Every change started with a failing test.
- Pull requests were stacked and squash-merged one layer at a time. After each merge, `main` was compared with that pull request's tree.
- Findings from outside review were reproduced with a script before anything was changed.

## Needed from the owner

| Item | Why |
|---|---|
| A GitHub App for this repository, with its secret | To run the pipeline on this repository's own work |
| A separate model key and a monthly spending limit | Same |
| Branch protection on `main` | At first, require only the CI checks that exist |
| When to tag v0.8.0 | After the demonstration repository has run it |
| An owner and material for the public mirror plan (v0.9) | Cross-repository runs depend on it |

## Deferred

Each of these has a written condition for resuming:
- migrating the existing autopilot step by step;
- local tick;
- cross-repository runs;
- more external answers and hooks.
