# coteam-pipeline

An issue-to-merge development pipeline for small product teams, run by coding agents inside
the team's own GitHub repository and CI.

You write an issue and put a label on it. An agent writes the change and opens a pull
request, a second agent reviews it, and a set of risk rules decides whether the pull
request is merged without a person, waits for a default, or is put in front of an owner.

Everything runs in your repository's GitHub Actions, with your own Anthropic API key (or
Claude subscription, or an OpenAI key for Codex) and a GitHub App that you create and hold the key of. The agent's job
can run on GitHub's machines or on one of yours. There is no server; the authors of this
project see nothing of your code or credentials.

## Status

**The current release is `v0.8.1`. It is young.**

The engine (`cli/`), the reusable workflows and the templates have run end to end on a
small public demonstration repository, with the real Claude Code CLI and the real GitHub
API: direct merges at levels 0 and 1, a level-2 question that took its default, a level-3
draft released by an owner, a spec issue of several rows, reworks (including merge
conflicts with the base branch), work the executor refused, and the daily spending limit.
The installer below has been run once from an empty start: plugin, questions, files, the
GitHub App, the installation pull request, the doctor, and a first issue through to an
approved pull request. The test suite drives the same roles against an in-memory GitHub, a
scripted agent and local git repositories.

Since `v0.2.0` the executor and the reviewer each run as three jobs, so that the bot's key
is never on the runner the agent ran on (see
[Threat model and known gaps](docs/install.md#threat-model-and-known-gaps)). That has run
on the demonstration repository too: new work, a rework with a merge conflict, reviews
and merges. `v0.1.0` does not have it; if you installed that, upgrade (see
[Upgrading](docs/install.md#threat-model-and-known-gaps)).

`v0.3.0` adds a status board (one issue that says where every piece of work is and what it
waits for, and a `status` command that prints the same), a daily limit on the number of
agent runs, a Claude subscription token as an alternative to the API key, and the agent's
job on a machine of your own
([how](docs/install.md#run-the-agent-on-your-own-machine)). The board has run on the
demonstration repository; a machine of one's own and a subscription token are tested only
in the test suite so far.

`v0.4.0` lets each role run the Codex CLI instead of Claude Code, for example Claude Code
writing and Codex reviewing ([how](docs/install.md#use-codex-as-the-executor-or-the-reviewer)),
with each CLI's quota tracked on its own and a switch that refuses one CLI on both sides.

`v0.5.0` fits repositories with their own ways: checks that follow the base branch are
waited for instead of sent back, the executor gets the log of a failed CI job (also from
another repository that reports back, when listed), risk rules can look at what a diff touches, an
executor may add files where it may not edit, Codex can run through
another endpoint, and each role's agent job can run somewhere else. None of it has run on a
real repository yet.

`v0.6.0` adds what happens around the merge, all off by default: a pull request behind the
base branch is brought up to date and merged once CI is green again (its review carries
over when the base touched none of its files); an issue can stay open after the merge
until an owner has verified the result; the status board shows what is released, and the
pipeline can tag and publish a release after each merge. None of it has run on a real
repository yet.

`v0.7.0` adds two more, also off by default: an owner can answer a decision item in plain
words, which an agent with read-only tools reads as one of the item's options, a new issue or
a question back, and applies only after a delay in which the owner can correct it; and a
command of the team's can take screenshots of a change to the user interface, which are
shown in the pull request and given to the reviewer. None of it has run on a real repository
yet.

`v0.8.0` fits teams with more of their own ways, again all off by default: a chain of
reviewers (one of them may be a command of the team's own), a second opinion on pull requests
the pipeline did not open, hooks that can make the pipeline stricter at fixed moments,
reruns of a flaky CI, follow-up issues after a merge, level 2 carried out at once, more work
labels, Simplified Chinese, and a clock on a machine of one's own. It also adds, off by
default as well: an agent with read-only tools, started by a label, that answers a question
about the code in a comment or drafts a feature request into a spec issue (a spec an owner
has approved is then held to that version); work handed over only by the label of an owner
or someone listed, and held to the issue as it was then; a review, as their commit status, of
pull requests people open; the writer and the reviewer kept apart by the models they are set
to run rather than by their CLIs; and risk rules for the files a change adds. On 2026-12-19 it
ran, in `record` mode and with Codex as executor and reviewer, on two repositories other than
the public demonstration repository above: a private one with a small Node project, and a
public test copy of this repository. Seen there: a change sent back once, then
approved and merged by hand; an issue without the label left alone, and one whose label did not
count (tried by taking the person who had put it on off the list of owners for that test); a
result thrown away because the label was taken off meanwhile; a change to the engine's own core
opened as a draft and put to an owner. Of the new keys only `authorize.work` and `language` were
on there; the others are tested only in the test suite so far.

`v0.8.1` is one fix and adds no keys. The executor reads the comments on an issue, the reviewer
read only its title and body and could send back as unrequested what an owner had asked for in a
comment. The reviewer is now given the comments the executor was given, and both are told what
they count for: an owner's adds to the issue or changes it, anyone else's is background
([more](docs/install.md#7-write-the-first-issue)). On 2026-12-22 its candidate ran on the private
repository above, in `record` mode, with `authorize.work.strict` on and Codex as executor and
reviewer: one documentation issue, to which an owner added a requirement in a comment before
putting the label on. The executor did what the comment asked, and the reviewer was given that
comment and approved; a comment written after the label reached neither. A rework, a spec issue
and comments by people who are not owners are tested only in the test suite so far.

What has not been verified: a codebase of real size, or any stack but a small Node
project; a repository owned by an organisation; answers by people who are not owners and
an unavailable model (both only simulated). Nobody has tried to attack it. Expect things
to break on first contact with a real codebase, and please open an issue when they do.

## Install

With [Claude Code](https://claude.com/claude-code), in a checkout of your repository:

```text
/plugin marketplace add Tinghecui/coteam-pipeline
/plugin install coteam-pipeline@coteam-pipeline
/coteam-pipeline:init
```

The skill reads your codebase, asks a few questions (who decides, which paths are risky,
how much may be spent per day), writes the config and three workflow files, creates the
GitHub App that acts as the bot (you press two buttons in your browser; its key goes
straight into your repository's secrets), and opens one pull request for you to merge. It
ends in `record` mode: the pipeline opens and reviews pull requests but merges nothing
until you switch it on.

The same installation by hand is in [docs/install.md](docs/install.md).

## Who it is for

A small team with its own product, one person who can say yes or no, and the habit of
shipping small changes that can be rolled back. The code must be on GitHub and the
repository must be allowed to run GitHub Actions on GitHub-hosted runners. Tests and
deployment can live anywhere. The agent is Claude Code or the Codex CLI. What the
pipeline writes to people is in English or, with `language: zh`, in Simplified Chinese.

It is not meant for teams that need several human approvals per change, or that cannot use
GitHub Actions.

## How it works

1. An issue carrying the work label (`pipeline`) is work. A plain issue is one pull
   request; a spec issue with a "PR split" table is one pull request per row, in order.
2. The **dispatcher** (`tick`) runs on repository events and on a schedule. It reads the
   issues, pull requests, checks and decisions, and starts whatever is due. It never runs
   an agent.
3. The **executor** (`fix`) runs the agent in a checkout of your repository, in a job that
   holds the model key and nothing it could write to GitHub with. A separate job, which
   never runs the agent or your code, takes the files it changed, checks them, and does
   the commit, the push and the pull request with the bot's key.
4. The **reviewer** (`review`) is a second agent with read-only tools, split over jobs the
   same way. It approves,
   rejects (the pull request goes back to the executor, a limited number of times) or asks
   for a person, and gives the change a risk level from 0 to 3. The paths a change touches
   set the lowest level it can get.
5. Low levels merge once the review and your CI are green. A level-2 change opens a
   decision item with options, and takes the recommended one after a set time if nobody
   answers. Level 3 always waits for an owner.
6. Limits on runs, reworks and spend, per issue and per day, stop the work and ask an
   owner instead of looping.
7. All state lives in your GitHub: labels, hidden marks in comments, commit statuses and
   one ledger branch. `mode: record` does everything except merge, and is where you start.

Read [Threat model and known gaps](docs/install.md#threat-model-and-known-gaps) before
pointing it at a repository where people you do not know can write issues: the agent's
job is kept away from the bot's key, but it holds your model key and a copy of your code,
and it is not a sandbox.

## Documents

- [docs/install.md](docs/install.md): installing by hand, step by step, what runs where,
  the threat model, and the known limits of 0.1.
- [docs/spec-format.md](docs/spec-format.md): how to write a spec issue.
- [docs/design-0.1.md](docs/design-0.1.md): the contract between the engine's modules
  (config, marks, ledger, review decision, dispatcher plan, roles).
  They describe the direction beyond 0.1 and are not a description of what exists.

## Development

Node 20 or newer, no dependencies.

```sh
npm test        # node --test test/*.test.mjs
```

## License

[MIT](LICENSE)
