# Installing the pipeline by hand

> **Status: `v0.8.1` is the current release, and it is young.** The engine has run end to
> end on a few small repositories set up to try it, and the installer once from an empty start.
> Expect corrections.

**The quick way** is the installer skill for Claude Code, which does everything below for
you and asks where a person has to decide. In a checkout of your repository:

```text
/plugin marketplace add Tinghecui/coteam-pipeline
/plugin install coteam-pipeline@coteam-pipeline
/coteam-pipeline:init
```

Its mechanical steps are commands you can also run yourself (`node cli/main.mjs init`
lists them): `init scan` reports what it finds in a checkout, `init files` writes the
three workflows and the starter config with the engine pinned, `init check` checks those
files before they are merged, and `init app` creates the GitHub App of step 1 in your
browser with the right permissions and stores its key and id (steps 1 to 3) without the
key ever being shown or saved to a file.

The rest of this page is the installation by hand, step by step. It should take about
half an hour. At the end the pipeline runs in **record** mode: it writes code, opens pull
requests and reviews them, but merges nothing.

Everything runs in your own repository's GitHub Actions, with your own Anthropic API key (or
Claude subscription) and your own GitHub App. The agent's job can run on GitHub's machines or
on one of your own. The engine has no server and its authors see nothing of yours.

You need:

- a repository on GitHub where you are an admin, with GitHub Actions enabled;
- tests that can be run with one command, and ideally a CI workflow that runs them on pull requests;
- an Anthropic API key, or a Claude subscription (see
  [Use a Claude subscription](#use-a-claude-subscription-instead-of-an-api-key));
- the `gh` command line tool, logged in (`gh auth status`), for the commands below.

In the commands, `ORG/REPO` is your repository, and `Tinghecui/coteam-pipeline@v0.8.1` stands
for the engine repository and the release you install.

## 1. Create the GitHub App (the bot's identity)

The pipeline acts as a GitHub App that you create and that only you hold the key of. An App
is used instead of the workflow's built-in token because a pull request opened with the
built-in token does not start your CI, and instead of a personal token because the bot's
work should be told apart from a person's.

Go to **Settings > Developer settings > GitHub Apps > New GitHub App** (for an organisation:
the organisation's settings, same path).

- **Name**: anything, e.g. `acme-pipeline`. The bot will comment as `acme-pipeline[bot]`.
- **Homepage URL**: your repository's URL (it is not used).
- **Webhook**: untick **Active**. The App receives no events.
- **Where can this GitHub App be installed?**: Only on this account.
- **Repository permissions**: exactly the following, everything else **No access**.

| Permission | Access | Why |
|---|---|---|
| Metadata | Read-only | Mandatory for every App; GitHub selects it for you. |
| Contents | Read and write | Push the work branches (`pipeline/...`), keep the ledger on the branch `pipeline/ledger`, read the config from the base branch, and merge pull requests (merging is a write to contents). |
| Issues | Read and write | Read the issues you hand over and their comments, write progress marks, open and close decision items, add and remove labels. |
| Pull requests | Read and write | Open pull requests, comment on them, label them with their level, mark drafts ready, close and merge them. |
| Commit statuses | Read and write | Post the review verdict as the commit status `pipeline/review`, and read the statuses your CI posts. |
| Checks | Read-only | Read the check runs of your CI on a pull request before merging. The pipeline creates no check runs. |
| Actions | Read and write | Start the executor and the reviewer (`workflow_dispatch` needs write) and see which runs are going. |
| Workflows | No access | Deliberately not granted: without it GitHub refuses any push from the bot that changes a file under `.github/workflows/`, whatever else went wrong. |

  No organisation permissions, no account permissions, no event subscriptions. In
  particular the App gets no access to **Secrets**, **Variables**, **Administration** or
  **Environments**.

Create the App, then on its page:

1. Note the **App ID** (a number).
2. **Generate a private key**. A `.pem` file is downloaded. It is the bot's password: keep
   it out of the repository and delete the file once it is stored as a secret (step 3).

## 2. Install the App on the repository

On the App's page: **Install App**, choose your account, **Only select repositories**, pick
the one repository. The token the engine mints is limited to the repository it runs in
even if you later install the App on more.

## 3. Add the secrets and variables

```sh
gh secret set PIPELINE_APP_KEY --repo ORG/REPO < path/to/the-key.pem
gh secret set ANTHROPIC_API_KEY --repo ORG/REPO          # paste the key when asked (or CLAUDE_CODE_OAUTH_TOKEN, see below)
gh variable set PIPELINE_APP_ID --repo ORG/REPO --body 123456
gh variable set PIPELINE_BOT --repo ORG/REPO --body "acme-pipeline[bot]"   # optional, see below
```

| Name | Kind | What it is |
|---|---|---|
| `PIPELINE_APP_KEY` | secret | The App's private key, the whole PEM file. |
| `ANTHROPIC_API_KEY` | secret | Your Anthropic API key. It is the only credential the agent is given. Set a spend limit on it in the Anthropic console as a second brake. |
| `CLAUDE_CODE_OAUTH_TOKEN` | secret, instead of the key | A Claude subscription token, made with `claude setup-token`. Used when there is no `ANTHROPIC_API_KEY`. See [Use a Claude subscription](#use-a-claude-subscription-instead-of-an-api-key). |
| `OPENAI_API_KEY` | secret, for Codex | Your OpenAI API key, when the config has the Codex CLI write or review (`agents:`). Given only to Codex. See [Use Codex](#use-codex-as-the-executor-or-the-reviewer). |
| `OPENAI_BASE_URL` | secret, for Codex, optional | Another endpoint in place of `api.openai.com`. See [Use Codex](#use-codex-as-the-executor-or-the-reviewer). |
| `PIPELINE_APP_ID` | variable | The App ID from step 1. |
| `PIPELINE_AGENT_RUNS_ON` | variable, optional | Where the agent's job runs. Empty or unset: GitHub's machines. See [Run the agent on your own machine](#run-the-agent-on-your-own-machine). |
| `PIPELINE_EXECUTOR_RUNS_ON`, `PIPELINE_REVIEWER_RUNS_ON` | variables, optional | The same for one role only; each wins over `PIPELINE_AGENT_RUNS_ON`. |
| `PIPELINE_BOT` | variable, optional | The login the App writes as: `<app-slug>[bot]`, where the slug is the last part of the App's public page, `github.com/apps/<app-slug>`. Used for one thing: `pipeline-tick.yml` skips the events caused by the bot's own comments and labels, which would otherwise each start a dispatcher round that finds nothing to do. |

The pipeline keeps its state in hidden marks inside comments, and believes a mark only when
its own login wrote it. It does not need `PIPELINE_BOT` for that: the engine asks GitHub
for the App's login itself, with the App's key, every time it starts. If the variable names
other logins (separated by commas), marks written by them are believed as well; that is
only useful when the repository's history holds marks from an earlier bot account. A
mistyped value costs some runner minutes and nothing else; the doctor compares it with the
App's real login when it is run with the App's key (step 6).

Do not store deploy keys, cloud credentials or package registry tokens under names the
pipeline workflows read; they read only the names above.

## 4. Copy the three workflows and the config

From the engine repository, at the release you install:

| Copy | To |
|---|---|
| `templates/workflows/pipeline-tick.yml` | `.github/workflows/pipeline-tick.yml` |
| `templates/workflows/pipeline-fix.yml` | `.github/workflows/pipeline-fix.yml` |
| `templates/workflows/pipeline-review.yml` | `.github/workflows/pipeline-review.yml` |
| `templates/pipeline.yml` | `.coteam/pipeline.yml` |

Keep the file names: the engine starts the workflows by these names.

In each workflow, replace `Tinghecui/coteam-pipeline` with the engine repository and `v0.8.1`
with the release, in **both** places (`uses: ...@v0.8.1` and `engine_ref: v0.8.1`). The two
must be equal: the first picks the workflow, the second the code it runs. Use a release tag
or a full commit SHA, not a branch, so that the pipeline changes only when you change it.

In `pipeline-tick.yml`, add the `name:` of your own CI workflows to the `workflow_run` list:

```yaml
  workflow_run:
    workflows: ["pipeline-fix", "pipeline-review", "CI"]
```

GitHub does not send a `check_suite` event when its own Actions runs finish, so without
this line a pull request whose CI just went green waits for the half-hourly schedule before
the pipeline looks at it again. CI that runs outside GitHub Actions needs nothing here.

In `.coteam/pipeline.yml`, every field is explained in the file. Set at least:

- `base`: your default branch;
- `stack.setup`, `stack.test`, `stack.check`: how to install, test and lint your project;
- `owners`: the GitHub logins who answer the pipeline's questions, and whose comments on an issue
  add to it or change it ([step 7](#7-write-the-first-issue)); empty: the repository's admins and
  maintainers;
- `risk.level3`: the paths where a mistake is expensive (login, payments, migrations, secrets);
- leave `mode: record`.

Commit the four files to the default branch (through a pull request if the branch is
protected). Scheduled, `workflow_run` and `workflow_dispatch` triggers only work for
workflow files on the default branch, and the config is only ever read from the base branch.

If Actions for the repository is limited to selected actions and reusable workflows
(**Settings > Actions > General**), allow `Tinghecui/coteam-pipeline/*`, `actions/checkout@*`
and `actions/setup-node@*`.

## 5. Create the labels

```sh
gh label create 'pipeline'          --repo ORG/REPO --color 1d76db --description 'Hand this issue to the pipeline'
gh label create 'pipeline:decide'   --repo ORG/REPO --color d93f0b --description 'A decision the pipeline needs from an owner'
gh label create 'pipeline:approved' --repo ORG/REPO --color 0e8a16 --description 'An owner released this pull request'
gh label create 'pipeline:redo'     --repo ORG/REPO --color 5319e7 --description "Do the closed pull request's work again"
gh label create 'pipeline:followup' --repo ORG/REPO --color c5def5 --description 'Noted in a review, not blocking'
gh label create 'pipeline:board'    --repo ORG/REPO --color c2e0c6 --description "The pipeline's status board"
gh label create 'level:0' --repo ORG/REPO --color 0e8a16 --description 'Risk level 0'
gh label create 'level:1' --repo ORG/REPO --color fbca04 --description 'Risk level 1'
gh label create 'level:2' --repo ORG/REPO --color d93f0b --description 'Risk level 2'
gh label create 'level:3' --repo ORG/REPO --color b60205 --description 'Risk level 3'
```

If you renamed labels in the config, the doctor (next step) prints the lines for your names.

## 6. Run the doctor

The doctor checks the installation and prints one line per check with what to do about it.
Run it on your machine, in a checkout of your repository, with a checkout of the engine next to it:

```sh
git clone --depth 1 --branch v0.8.1 https://github.com/Tinghecui/coteam-pipeline ../coteam-pipeline
GITHUB_REPOSITORY=ORG/REPO PIPELINE_TOKEN="$(gh auth token)" node ../coteam-pipeline/cli/main.mjs doctor
```

The doctor reads the repository through the GitHub API and fetches the config from the
base branch; it changes nothing, except that `doctor --fix` creates the labels that are
missing. A config that is missing or does not load is reported like any other problem.

With your own login as the token, the doctor can see the labels, the workflows, the names
of the secrets and variables (never the value of a secret), your CI and the branch
protection. What it cannot see from there is whether the *App* has the right permissions.
To check those exactly, run it once as the App, before you delete the key file:

```sh
GITHUB_REPOSITORY=ORG/REPO PIPELINE_APP_ID=123456 PIPELINE_APP_KEY="$(cat path/to/the-key.pem)" \
  node ../coteam-pipeline/cli/main.mjs doctor
```

GitHub then tells the engine what the App's token may do, and the doctor compares that
with the table in step 1 (a permission that is missing fails; `Workflows`, `Secrets` or
`Administration` granted by mistake is a warning). As the App it usually cannot list
secrets and variables; those lines then say "cannot check".

Fix every `FAIL`. A `warn` is worth reading; `skip` means the token was not allowed to
look, and tells you where to look yourself.

## 7. Write the first issue

Pick something small and real: a bug with a clear reproduction, or a missing test. Write an
ordinary issue that says what is wrong, what should happen instead, and how one can tell it
is fixed. Then put the label `pipeline` on it.

Only people who can label issues can hand work to the pipeline, and that is the point: an
issue written by a stranger is not given to the agent until one of you labels it. Read an
outsider's issue before you label it; its text becomes instructions to the agent.

Comments on the issue count too. The executor is given the last ten that people wrote before
its run started (with `authorize.work.strict`: before the label was put on), and the reviewer
is given the same ones. What an owner writes in a comment adds to the issue or changes it,
and the later word holds. What anyone else writes is background, for the executor too: put a
requirement of theirs into the issue's text. An owner is a login in `owners`, or an admin or
maintainer of the repository when that list is empty; someone who may put the label on
(triage or write access, `authorize.work.people`) is not one for that alone. A comment written
later reaches neither of them until the executor runs on the issue again, for a rework say
(with `authorize.work.strict`: once the label was also taken off and put on again). One that is
edited or deleted after the executor read it is not shown to the reviewer, who is told so.

If one of you would rather do a labelled issue yourself, open your own pull request and
write `Fixes #<issue>` in its description (or title). While that pull request is open the
pipeline leaves the issue alone: no run, no comment; the `pipeline-tick` log says so in one
line per round. If you close it without merging, the pipeline takes the issue up again.

Larger work goes in a spec issue with a PR split table, one pull request per row. The
format is in [spec-format.md](spec-format.md); check a draft with
`node ../coteam-pipeline/cli/main.mjs spec check draft.md`.

## 8. Run in `record` first

In record mode the pipeline does everything except merge and take decisions for you.
Within a minute of the label, **Actions** shows a `pipeline-tick` run, then
`pipeline-fix #<issue>`, then a pull request from a `pipeline/...` branch, then
`pipeline-review PR #<number>`.

Look at these before you trust it:

- **The status board**: an issue titled "Pipeline status", opened by the bot after its
  first round. It lists every open pipeline pull request and every work issue with one
  line on where it is and what it waits for (an owner, CI, a free slot, the daily budget,
  the agent's quota), and says at the top when nothing new can start and why. The tick
  rewrites it whenever that changes; pin it if you like. The same text, without writing
  anything, is printed by
  `node ../coteam-pipeline/cli/main.mjs status --repo ORG/REPO` (it uses your `gh` login).
  Set `board: false` in the config to have no board.
- **The pull request's description**: is the summary true, and does the "not run or not
  verified" section admit what was not checked?
- **The evidence**: the new test failing before the change and passing after it.
- **The review comment**: its verdict and its risk level. Would you have assigned the same
  level? If a risky path came out as level 0 or 1, add it to `risk.level3` or `risk.level2`.
- **Your CI on the pull request**: it must have started (it does when the App opened the
  pull request) and it must be green.
- **The `pipeline-tick` log**: in record mode it prints "skipped: merge PR #n (mode is
  "record")" for every merge it would have made. Would you have merged each of those?
- **The cost**: the ledger (`ledger.jsonl` on the branch `pipeline/ledger`) has one line
  per run with turns and dollars. Compare with `limits.issue_max_usd` and `limits.daily_usd`.
- **Decision items**: issues labelled `pipeline:decide`. Answer with the option's letter
  (`A`, or `B: do it this way`) and see that the answer is applied.
  A question about a pull request stays in one item across reworks: when new commits
  raise the same kind of question, the item is rewritten for them and says so in a comment,
  and answers given before that comment do not count.

Merge the pull requests yourself for now. When a week of them needed nothing from you
that the pipeline did not already ask, switch on:

```yaml
mode: on
```

and run the doctor again. It warns if the repository has no CI checks at all: then the
review would be the only thing between the agent and your base branch.

Recommended at that point: protect the base branch, require pull requests, and require your
CI checks plus the status `pipeline/review`. If the rule requires approving reviews from
people, the bot cannot merge by itself; either leave that requirement out or add the App to
the rule's bypass list. The ledger branch `pipeline/ledger` must stay pushable by the App.

**How late things can be.** The pipeline moves when GitHub sends it an event (a label, a
comment, a finished run) and otherwise twice an hour, on a schedule. Things that happen by
the clock alone, such as a level-2 question taking its default after
`merge.default_after_hours`, happen at the first scheduled round after their time. GitHub
does not promise scheduled runs: under load it starts them late and sometimes drops one,
so "after 24 hours" can mean 24 hours and half an hour, occasionally an hour more. Nothing
is lost when a round is dropped; the next one reads the whole state again. To run a round
now, start `pipeline-tick` by hand from the Actions tab. If the schedule turns out to be too
thin for you, see [A clock of your own](#a-clock-of-your-own).

**When the daily budget is used up** (`limits.daily_usd`, or `limits.daily_runs` if you set
it), nothing new starts until midnight UTC. The pipeline says so once a day, in a comment on each issue or pull request
that is waiting, so that waiting does not look like a pipeline that stopped.

To stop everything at once, set `mode: off`, or disable the three workflows in the Actions tab.

## A clock of your own

On a busy day GitHub may start the half-hourly round only once or twice. Events still start
rounds, so work that people or CI push along is not held up; what waits is everything that
happens by the clock alone (a default after `merge.default_after_hours`, a retry after a
pause, the next row after a quiet merge). If that matters, let any machine that is always on
keep the time:

```bash
# crontab -e: every ten minutes, start a round unless one started in the last 20 minutes
*/10 * * * * cd /path/to/coteam-pipeline && node cli/main.mjs clock --repo OWNER/REPO --every 20 >> "$HOME/pipeline-clock.log" 2>&1
```

- The command asks GitHub to start `pipeline-tick` (a `workflow_dispatch` on the default
  branch) and exits. The round itself runs on GitHub as always, one at a time and with the
  bot's own credentials; the machine runs no agent, needs no checkout of your repository and
  keeps no state.
- It starts nothing when a round is waiting or running, or when one started less than
  `--every` minutes ago, whatever started it. It only fills the gaps the schedule leaves, so
  a healthy schedule and the clock together cost no more rounds than the schedule alone.
- The token: `PIPELINE_TOKEN` in the environment if set, else `GH_TOKEN`, else the `gh`
  login of the user cron runs as. It must be able to read and start workflows of the
  repository: a fine-grained token with "Actions: read and write" on this one repository is
  enough, and is all it should have. Do not put the App's private key on this machine for it.
- `--dry` prints what it would do. `--ref BRANCH` names the branch whose `pipeline-tick.yml`
  runs, if that is not the default branch.
- Keep the `schedule:` in `pipeline-tick.yml`: it is the fallback when this machine is off.

## Run the agent on your own machine

The agent's job can run on a machine of yours instead of GitHub's: a Mac mini, a Linux box,
a cloud VM, anything you can register as a GitHub Actions
[self-hosted runner](https://docs.github.com/en/actions/hosting-your-own-runners). Only that
one job moves. The jobs that hold the bot's key (the dispatcher, `prepare` and `publish`)
always run on GitHub's machines, so your machine never sees the key; they take a minute or
two each.

1. Register a runner for the repository, as a user of its own that has nothing on it but
   what the agent needs, and give it a label of its own, for example `pipeline`. Use that
   label for no other workflow: the agent can change anything that user can, and a job of
   another workflow on the same machine would run after it.
2. Install Claude Code for that user and log in once (`claude`, then `/login`), or keep
   using a secret (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`); a secret, when set,
   is used instead of the machine's login. If `claude` is not on the runner's `PATH`, put
   `PIPELINE_CLAUDE_BIN=/path/to/claude` in the runner's `.env` file. Node and git are
   needed too.
3. On that machine, as that user, run the machine check:

   ```sh
   git clone --depth 1 --branch v0.8.1 https://github.com/Tinghecui/coteam-pipeline ~/coteam-pipeline
   node ~/coteam-pipeline/cli/main.mjs doctor --runner --try                 # add --cli codex (or --cli claude,codex) for Codex
   ```

   It fails when the CLI is missing or too old, when it is not logged in, or when this user
   holds a GitHub credential the agent could pick up (`GH_TOKEN`, `~/.git-credentials`, a
   `gh` login, a GitHub entry in `~/.netrc`, an extra git header). It warns about SSH keys,
   git credential helpers and other credentials it finds (cloud, container, package
   registries). It prints names and paths only, never what the files hold. `--try` asks
   the CLI one tiny question, which is one request on your account.
4. Point the agent's job at the runner:

   ```sh
   gh variable set PIPELINE_AGENT_RUNS_ON --repo ORG/REPO --body '["self-hosted", "pipeline"]'
   ```

   One label without brackets (`self-hosted`) works as well. To go back to GitHub's
   machines, delete the variable.

   To move one role only, set `PIPELINE_EXECUTOR_RUNS_ON` or `PIPELINE_REVIEWER_RUNS_ON`
   instead (same values); each wins over `PIPELINE_AGENT_RUNS_ON` for its role. A common
   split: the executor, which installs, builds and tests for minutes on end, on your machine;
   the reviewer, which only reads, on GitHub's. The role that stays on GitHub's machines
   still needs its CLI's secret; the doctor checks each role. Callers from before `v0.5.0`
   pass only the shared variable: copy the `agent_runs_on:` line from the templates.

The engine refuses to run the agent on a self-hosted runner for a **public** repository,
because the agent runs the repository's code and a self-hosted machine keeps what a job
leaves behind. The run ends as "the agent is unavailable (runner)", nothing is charged to
the issue, and the job's log says why. If you accept that risk, set
`self_hosted: { allow_public: true }` in the config. The engine also refuses a Claude Code
older than the one it was written for (the version it needs is in the log).

A machine that is offline or busy holds the work: the job waits in GitHub's queue, and the
status board shows the executor runs as going.

GitHub announced in December 2025 a charge of $0.002 per minute for self-hosted runners and
then postponed it. Its billing documentation listed self-hosted runners as free when this
was written (November 2026). Check the current terms.

What it costs, for a **private** repository: every job on GitHub's machines counts against
the account's included Actions minutes and is billed per minute past them (public
repositories are not billed). The jobs that hold the bot's key are short. The agent's job is
the long one: the executor runs for as long as the agent works and the setup, test and
check commands take, which for a project with a slow build is most of an hour or more per
run. Moving the executor to a machine of your own takes that out of the bill; leaving
everything on GitHub's machines is simpler. Both are supported, per role.

## Use a Claude subscription instead of an API key

The agent can run on a Claude subscription instead of an API key:

- **On GitHub's machines**: make a long-lived token with `claude setup-token` (on your own
  machine, logged in to the subscription) and store it as the secret
  `CLAUDE_CODE_OAUTH_TOKEN`. Leave `ANTHROPIC_API_KEY` unset; when both are set, the API key
  is used.
- **On your own machine**: log the runner's Claude Code in to the subscription and set no
  model secret at all (see above).

A subscription has usage windows rather than a bill. When the window is used up the run
ends as "the agent is unavailable (quota)" and the pipeline waits until the time Claude
Code reports, then sends one run to try again; nothing is charged to the issue. The dollar
figures in the ledger are what Claude Code reports for the run, which for a subscription is
an estimate, not a charge. To cap how much the pipeline takes of your subscription, set
`limits.daily_runs`, the number of agent runs a day (executor and reviewer together).

Check that your subscription's terms allow this use.

## Use Codex as the executor or the reviewer

The executor and the reviewer can each run the [Codex CLI](https://github.com/openai/codex)
instead of Claude Code. A reviewer that is not the model that wrote the code is the usual
reason:

```yaml
agents:
  executor: claude
  reviewer: codex
```

- **Credential**: on GitHub's machines, store an OpenAI API key as the secret
  `OPENAI_API_KEY` (`gh secret set OPENAI_API_KEY --repo ORG/REPO`). Each CLI is given only
  its own credential: Claude Code never sees the OpenAI key, Codex never sees the Anthropic
  one. On a machine of your own, log that machine's Codex in (`codex login`) instead, and
  check it with `doctor --runner --cli codex --try`; its own `~/.codex/config.toml` is used,
  so a provider set there keeps working.
- **Another endpoint**: the secret `OPENAI_BASE_URL` points Codex at an endpoint that speaks
  OpenAI's API in place of `api.openai.com` (a gateway, say), with `OPENAI_API_KEY` as its
  key. Codex itself does not read that variable; the engine gives it as the
  `openai_base_url` setting.
- **Models**: `models.reviewer` (or `.executor`) names a Codex model, or `""` for its
  default. A preset's Claude model is not carried over to a role you move to Codex.
- **Cost**: Codex reports tokens, not dollars. Its runs are recorded at $0, so
  `limits.daily_usd` and `limits.issue_max_usd` do not hold them back: set
  `limits.daily_runs`. `limits.issue_max_runs` counts as before. The doctor warns when
  Codex is used and `daily_runs` is 0.
- **Quota**: when Codex is out of quota or logged out, what runs on Codex waits and the
  rest goes on: with Claude Code writing and Codex reviewing, a Codex outage holds the
  reviews and not new work.
- **Upgrading from `v0.3.0`**: copy the `OPENAI_API_KEY:` line of the `secrets:` block of
  `templates/workflows/pipeline-fix.yml` and `pipeline-review.yml` into yours (from
  `v0.4.0`: the `OPENAI_BASE_URL:` line, if you
  use them); the doctor says when one is missing. GitHub's machines install the Codex version given by the
  `codex_version` input.
- **To keep the two sides apart**, set `review: { independent: true }`: the config is then
  refused when the executor and the reviewer are the same CLI.
- **To keep them apart by model**, set `models: { strict: true }`. Independence is then judged
  by the models each side is expected to run, never by which CLI runs them:
  - `models.executor` and the reviewer's model (`models.reviewer`, or each reviewer's own
    `model` in a list, a command's too) must be named, and the first reviewer's must not be the
    executor's. Otherwise the config is refused and says what to add.
  - Two names are one model only when `models.aliases` says so:
    `aliases: { claude-opus-5-5: [claude-opus-5-5-20261101] }`. No other likeness between
    names, and no CLI name, counts.
  - A later reviewer of the executor's model only stands in when no reviewer of another model
    can be used now. What it approves is not taken as an approval: the level is 2 at least, an
    owner releases that commit, and it never merges on a recommendation, by default or because
    an earlier commit was released or reviewed. A rejection stands as it is.
  - What a reviewer's CLI says it ran is checked too, but it is no proof (Codex repeats the
    model it was given; a command says what it likes). A report of the executor's model, or one
    without the expected model, is treated like the same model. No report: the configured
    models decide.
  - The review comment shows the configured models, who reviewed, what its CLI reported and,
    when it is held, why. Pull requests people open (`review.people`) are not judged this way.

The executor runs Codex without Codex's own sandbox, for the same reason Claude Code's
shell is open: it has to install, build and test. The reviewer runs it in Codex's read-only
sandbox where that sandbox can start. On Linux it needs user namespaces, which GitHub's
machines and many containers do not allow; there the reviewer runs without it, and the job
log says so (see the threat model below).

## More than one reviewer, and a reviewer of your own

`agents.reviewer` can be a list. The first reviewer in it reviews; when it cannot be used,
the next one stands in until it is back:

```yaml
agents:
  executor: claude
  reviewer:
    - command: .coteam/hooks/second-opinion.sh   # a program of your own
      name: second-opinion
      model: some-model                           # shown in the review; optional
      runs_on: [self-hosted, reviewer]            # where its job runs; optional
    - cli: claude
      model: claude-opus-5-5
```

- **A link** is an agent CLI the engine knows (`cli: claude` or `cli: codex`, each at most
  once) or a `command`. Each link names its own `model`; leave `models.reviewer` empty.
- **When a link "cannot be used"**: its CLI reports quota, overload or a lost login; or,
  for a link with another one behind it, it did not answer at all (it crashed, ran out of
  time, or its job left nothing). That review is not counted as a failed attempt of the
  pull request. The link then rests for 30 minutes (or until the time its quota resets),
  the pull request is reviewed again at once by the next link, and after the rest one
  review is sent to the first link again to see whether it is back.
- **You can see who reviewed**: every review names its reviewer, and a stand-in's review
  says whose place it took and why. Reviews wait only when every link is resting.
- **`runs_on`** sends that link's job to a machine of your own, for a tool that is logged in
  there. The other links run where `PIPELINE_REVIEWER_RUNS_ON` says. A self-hosted machine
  is refused for a public repository, as for every agent job.
- When that machine is switched off, the job waits in GitHub's queue. The dispatcher cancels
  a review run that is still not over 40 minutes past `limits.reviewer_minutes`; the run's
  last job then finds no answer and hands the pull request to the next link, as above. (Only
  with more than one link: a single reviewer has nobody to hand over to.)
- While the first link cannot be used, the board says so at its top, with how many reviews a
  stand-in has done since. Nothing else changes: it is tried again by itself.
- With `review.independent: true` the first link must not be the executor's CLI. A later
  link may be, as the stand-in. A change it then approves is treated as level 2 at least: an
  owner is asked "merge it as it is?" in a decision item, and with the default rule for
  level 2 it merges when nobody answers in time. The review comment says that the author
  reviewed its own change.
- The answerer (`answers.agent`) uses the first link that is a CLI.

**A command** is a program that reviews in place of an agent CLI: a wrapper around another
vendor's tool, say.

- A relative path is a file of your repository, taken from the base branch (never from the
  pull request under review); an absolute path is a program of the machine. Arguments may
  follow, separated by spaces; no shell reads the line.
- It is started in a checkout of the change (the pull request merged into the base branch),
  with the prompt on stdin and, as its last argument, the path of a file holding the JSON
  schema of the answer.
- It prints the answer, one JSON object that fits the schema, as the last line of its
  output that is a JSON object, and exits 0. The object may carry
  `"_usage": { "model": "...", "turns": 3, "usd": 0.02 }`.
- Exit code 75 means "I cannot be used right now" (not logged in, out of quota), with the
  reason as the last line of stderr.
- It gets an ordinary shell environment: no GitHub token, no pipeline variable, and no
  agent CLI's key. It uses the login its machine has for its tool. Its answer is treated
  like any reviewer's: validated, and never able to lower the level the paths require.
- The executor can never change it: everything under `.coteam/` is closed to the executor.

```sh
#!/bin/sh
# .coteam/hooks/second-opinion.sh <schema file>; the prompt is on stdin
some-tool --read-only --json-schema "$1" || exit 75
```

## A second opinion on pull requests that are not the pipeline's

To see what the pipeline's reviewer makes of pull requests that people (or another tool)
open, before any of your work goes through the pipeline, name their branch prefixes:

```yaml
review:
  shadow: [team/, feature/]
```

- Each open pull request on those prefixes, from this repository, into the base branch and
  not a draft, gets one review per head commit. It is the same review as for the pipeline's
  own pull requests: the same prompt, the same reviewers, the same risk levels by path.
- It leaves **one comment**, headed "Pipeline review (second opinion)", and a line in the
  ledger. No commit status, no level label, no decision item; the dispatcher never merges
  such a pull request and never sends it back to an executor. A required check of yours is
  not touched.
- The review is checked against the issue the branch names (`team/12-...`) or the one the
  description closes ("Fixes #12"), when there is one: its title and body, not its comments.
- It costs what a review costs and counts toward `limits.daily_usd`. The dispatcher asks
  for three a round at most, tries a head twice, and waits two hours after a run for a pull
  request before asking again (a run can end without a comment, on a conflict with the
  base, say).
- A prefix may not overlap `branch_prefix`. Take the key out and the reviews stop; the
  comments stay.

## A review status on pull requests people open

To have the pipeline review the pull requests that people (or a session they run) open, and
say so in their commit status, without its levels holding them back:

```yaml
review:
  people: true
  # true: a rejection holds the merge (failure); false, the default: it is said, not enforced
  people_blocks: false
  # agents outside this pipeline: their pull requests are never taken for a person's
  agent_branches: [bots/]
```

- Every open pull request from this repository into the base branch, not a draft, gets one
  review per head commit. Not the pipeline's own (`branch_prefix`), not those on
  `review.shadow` (they stay a second opinion) and not those on `agent_branches`.
- The review is checked against the issue the description closes ("Fixes #12"), when there is
  one: its title and body, not its comments.
- The review sets the commit status (`status_context`) and the level label, and leaves its
  comment. **Approved is success at every level**; the level is only a label.
- With `people_blocks: false` (the default) every other outcome is success too, and the
  status description says what it was: "Does not hold the merge: Rejected: 2 problems, ...".
- With `people_blocks: true`: rejected, or approved with a problem listed, is failure; a
  reviewer that could not decide is failure, with the question for a person; a review that
  did not run (out of time, no valid answer, the agent's quota, the day's budget, a conflict
  with the base) is error.
- Either way nothing is merged, sent back or put to an owner, and no decision item is opened.
- A new commit is reviewed again. A review that ends after a newer commit was pushed sets
  the status of its own commit and leaves the level label alone.
- The dispatcher asks for three a round at most and tries a head twice; a try the agent's
  quota stopped is tried again once the agent can be used. It costs what a review costs
  and counts toward `limits.daily_usd`.
- To make the review required, add `status_context` as a required check of the base branch.
  Take the key out and the reviews stop; statuses already set stay.

## Hooks: rules of your own

A hook is a command of your repository that the pipeline runs at a fixed moment. It gets a
JSON document on stdin and prints a JSON object as its answer (the last line of stdout that
is one). A hook can make the pipeline slower or stricter, never looser: none of them can
approve or lower a level, and none can answer for a person (one may pass on a choice an
owner made elsewhere, and that is held to everything a comment by that owner is held to).

A hook's command is written like a reviewer's command: a program and its arguments, no
shell. A relative path is a file of your repository **as it is on the base branch**, so a
pull request cannot change the hook that judges it. A hook never runs where the bot's key
is: the first two below run in an agent's job (no model credential either, the same
environment as a `stack.check` line), the hooks of a round in jobs of their own.

```yaml
hooks:
  review_extra: .coteam/hooks/review-extra
```

**`review_extra`** runs after the reviewer answered, in the checkout of the change (the
merge commit; `HEAD^1` is the base, so `git diff --name-only HEAD^1` lists the files).

- stdin: `{ "hook": "review_extra", "pr": 7, "issue": 12, "base_sha": "...", "merge_sha": "...",
  "review": { "verdict": "approve", "level": 0, "problems": [], "summary": "..." } }`
- stdout: `{ "level": 2, "why": "touches the price list", "problems": [{ "where": "e2e/",
  "what": "a fix of a P0 bug needs a regression case" }] }`, every key optional. `{}` adds
  nothing.
- A `level` above the reviewer's is taken; a lower one is ignored. `problems` turn an
  approval into a rejection that goes back to the executor like the reviewer's own (shown
  as "project rule" in the comment). When the reviewer already asked for a person, the
  question stands and the problems are listed next to it.
- A hook that exits non-zero, prints no JSON or runs longer than 5 minutes fails the
  review: nothing is approved, and the review is tried again like any review that failed.

**`resolve_conflict`** runs in the executor's job when a pull request conflicts with the
base branch, before the agent is asked. Many conflicts need no thought: two sides added
keys to the same file of translations, or lines to the same changelog.

- It runs in the checkout with the merge stopped: the conflicted files hold conflict
  markers. stdin: `{ "hook": "resolve_conflict", "pr": 7, "base_sha": "...", "head_sha": "...",
  "files": ["locales/en.json"] }`. It rewrites the files it can resolve and prints `{}`.
- A file left without conflict markers counts as resolved. When that is all of them, and
  the conflict was all that was wrong with the pull request (it was reviewed and not
  rejected, no check failed, no owner asked for a change), the result is pushed as a merge
  commit and **no agent runs**. `stack.check` still runs on it, the pipeline's own checks
  of a resolved conflict apply (no markers left, nothing of the base thrown away), and the
  new head is reviewed again. It does not count as one of the issue's runs.
- Otherwise the agent takes over from what the hook left: the files it could not resolve,
  or the rest of the rework. A hook that fails changes nothing: the agent resolves the
  conflict as it does without one.

### Hooks of a round

Two hooks run next to the dispatcher rather than next to an agent. The dispatcher's job
holds the App's key, and for that reason runs no code of your repository; so these two run
in **jobs of their own, without that key**, and what they say reaches the dispatcher as
data that it checks field by field. They are off until you ask for them in
`.github/workflows/pipeline-tick.yml`:

```yaml
    with:
      round_hooks: true
    secrets:
      PIPELINE_APP_KEY: ${{ secrets.PIPELINE_APP_KEY }}
      PIPELINE_HOOK_SECRET: ${{ secrets.PIPELINE_HOOK_SECRET }}   # optional
```

and name them in the config (the file on the default branch is the one that runs):

```yaml
hooks:
  round_before: .coteam/hooks/round-before
  round_after: .coteam/hooks/round-after
```

`round_hooks: true` adds one short job to every round (and a second one to rounds that did
something), which on a private repository is billed like any job. (On a private repository,
`hosted_runner: ubuntu-slim` in the same `with:` puts the round's jobs on GitHub's 1-core
machine, a third of the price per minute; each job of a round is billed at least one minute.) A hook runs in a checkout
of the default branch and gets two things besides an ordinary environment:
`$PIPELINE_HOOK_SECRET`, if you pass that secret (a credential of your own, for the board
or chat the hook talks to), and `$GH_TOKEN`, the job's own token, which can read this
repository's contents and, on a public repository, its issues and pull requests.

**`round_before`** runs before the dispatcher looks at the repository.

- stdin: `{ "hook": "round_before", "repo": "owner/name" }`
- stdout, every key optional:

  ```json
  { "hold":    [{ "pr": 7, "why": "deploy freeze until Monday" }],
    "fail":    [{ "pr": 8, "sha": "<the full head commit>", "name": "canary", "why": "error rate up after the preview deploy" }],
    "answers": [{ "item": 31, "key": "B", "by": "ann", "at": "2026-12-09T10:00:00Z", "text": "keep the old default" }] }
  ```

- `hold`: the pull request is not merged, and not brought up to date, in this round,
  whatever else is true of it; the board says why. It holds for as long as the hook says so.
- `fail`: something outside GitHub failed for that very commit. The dispatcher records it
  as a failed commit status `hook/<name>` with your `why` as its description, and from then
  on it is a failed check like any other: the pull request goes back to the executor, which
  reads the description. An entry for a commit that is no longer the head is ignored. A
  system that can write commit statuses itself needs no hook for this.
- `answers`: an owner's choice on a decision item, made somewhere else (a tick box on a
  board of your own, a button in a chat). It counts like a comment on the item and no more:
  `by` must be an owner, `key` an option of that item, an option that needs a sentence needs
  `text`, and `at` (when the person chose) must be later than the question, so that a choice
  made about an earlier commit is not applied to a new one. A comment on the item itself
  comes first.
- A hook that exits non-zero, prints no JSON or runs longer than 5 minutes, and a job that
  hands nothing over: **nothing is merged in that round**. Everything else goes on.

**`round_after`** runs after a round that did something.

- stdin: `{ "hook": "round_after", "repo": "owner/name", "round": { "mode": "on", "done":
  ["merge PR #40", ...], "failed": [...], "planned": { "merge": [{ "pr": 40, "issue": 12 }],
  "answers": [{ "item": 31, "key": "B", "by": "ann", "how": "answer", "effect": "rework", "pr": 8 }],
  "items_opened": [...], "items_closed": [...], "waiting": [...], "fix": [...], "rework": [...],
  "review": [...] } } }`. `planned` is what the round set out to do; `done` and `failed`
  say, in the words of the log, what came of it.
- Its output is ignored, and a hook that fails is a line in the log: the round it is told
  about is over. Use it to bring a board of your own up to date or to send a message when
  an answer was applied.

**Before the commit** needs no hook: a `stack.check` command may rewrite files (a
formatter), and what it leaves is what is committed. Each `stack.setup` and `stack.check`
line gets `$PIPELINE_BASE_SHA`, the commit of the base branch the change stands on, so a
line can work on the change alone: `git diff --name-only "$PIPELINE_BASE_SHA" -- '*.rs'`.

## A CI that fails now and then

When a check of a pull request fails, the pipeline sends the failure to the executor, which
costs a run even when the failure had nothing to do with the change (a network hiccup, a
test that is flaky). With

```yaml
ci:
  flaky_reruns: 2
```

the dispatcher first runs the failed jobs again, up to that many times for one head commit,
and only then sends the failure back. Each rerun is said in a comment on the pull request.

- Only checks that are GitHub Actions runs of this repository can be run again. If anything
  else on the head failed too (a commit status, another service's check), nothing is rerun
  and the failure goes to the executor at once.
- A rejection by the reviewer or a change an owner asked for is never held back by this.
- After asking for a rerun the dispatcher leaves the pull request alone for 10 minutes: the
  old failure stays on the head for a moment.

## Merge only what is up to date

By default the pipeline merges an approved pull request as soon as its CI is green, even
when the base branch has moved on since. Two changes that each passed CI can still break
each other. With

```yaml
merge:
  require_up_to_date: true
```

a pull request that is behind the base branch is first brought up to date (the pipeline
merges the base branch into it, like the "Update branch" button) and merged only once CI
is green on that new commit. The review carries over to the new commit when the base
changed none of the files the pull request changes; otherwise the pull request is reviewed
again (so is one into which anything but the base branch was merged). If an owner had
released it with the `pipeline:approved` label and it is reviewed again, put the label on
again after that review. If GitHub refuses the update twice (it does when the base changed a file under
`.github/workflows/`, which the App may not push), the status board says so: press
"Update branch" yourself and the pipeline goes on from there.

## Keep issues open until someone has checked the result

By default the pipeline closes an issue once all of its work is merged. With

```yaml
issues:
  on_merge: verify
```

pull requests say `Refs #N` instead of `Fixes #N`, and the merged issue stays open with
the `pipeline:verify` label (create it first, or let the doctor's `--fix` do it). The status
board lists such issues under "Merged, waiting for verification". When the result is right,
close the issue. When it is not, write on the issue what is wrong and remove the
`pipeline:verify` label: the pipeline works on it again (for a PR split, add a row for what
is still to do). A row of another issue's PR split that depends on this issue waits until you
close it.

## Follow-ups that do not get lost

A review can note things that do not block the merge: a defect that was there before, a
test that proves less than it says. They are in the review comment, and a merged pull
request's comments are rarely read again. With

```yaml
issues:
  followups: true
```

the dispatcher opens one issue per merged pull request that has such notes, right after it
merges it, with the label `labels.followup` (`pipeline:followup`). The issue lists the
notes, one line each. It is not work for the pipeline: a person reads it and puts the work
label on it, splits it, or closes it.

Only pull requests the pipeline merges itself get one; a pull request a person merged by
hand does not.

## Releases

The pipeline can follow your releases and make them.

```yaml
release:
  track: "v*"
```

shows on the status board which merged pull requests are released, and in which version
("Merged, waiting for a release" and "Released (last 7 days)"), and labels them
`pipeline:released`. Your releases are the tags that match the pattern and end in a version
(`1.4.2`); the highest version is the newest release. For the board to update as soon as you
release, the tick caller needs the `release: types: [published]` trigger of the template.

```yaml
release:
  tag: true
  prefix: v
```

makes the releases too (in mode `on`): after each round that merged pipeline pull requests,
the pipeline tags the newest merge commit with the next version and publishes a GitHub
Release that lists them. The patch number goes up by one; put `release:minor` or
`release:major` on the pull request or its issue for more. The first release is `v0.1.0`.
A workflow of yours that runs `on: release` then deploys it. With `tag: true`, tracking is
on by itself (`<prefix>*`); a `track` of your own must match the tags the pipeline makes.
If GitHub refuses a release twice (a tag rule, say), the board asks you to look. Create the
labels first, or let the doctor's `--fix` do it.

## Level 2 without waiting

A level-2 change is one the reviewer approves but sees a choice in: it writes the question,
the options and which one it recommends into a decision item. By default that item waits
for an owner (or for `merge.default_after_hours`). A team that reads its decisions after
the fact rather than before can turn the order around:

```yaml
merge:
  act_on_recommendation: true
```

The item is still opened, and in the next round (seconds later: opening it starts one) the
recommended option is carried out: the pull request is released for merging, or sent back
to the executor with the recommended change. The item says so and **stays open**. Nothing
closes it but you: close it when you have seen it, or answer it with another letter to
change course. Such an answer is followed while there is something left to change: "close
the pull request" until the pull request is merged; the other options until it is merged or
has new commits (they were written about the commit the item names). After that the item
tells you it is too late and closes; what should be undone then is a new issue.

When a rework that was carried out this way leads to a new commit with a level-2 question
again, the same item is rewritten for it and carried out again: one item per pull request.
Level 3, `needs_human` and drafts are not touched by this key: they wait for an owner. In
`record` mode nothing is carried out, as with every default. The difference to
`merge.auto_max_level: 2` is the item: there level 2 merges with nothing to look at
afterwards, and a recommended rework is never made.

## Answer decision items in your own words

By default only an option letter is an answer to a decision item (`A`, or
`B: what to change`). With

```yaml
answers:
  agent: true
```

and `templates/workflows/pipeline-answer.yml` copied to `.github/workflows/`, an owner's
answer in plain words ("looks fine, ship it", "make the button smaller first") is read by an
agent: the reviewer's CLI and model, with read-only tools and nothing else to read. It may
only pick one of the item's options (with your instructions, for a rework), open a new plain
issue for a separate request (nobody works on it until you label it), or ask you back. It
says on the item how it read you; a choice is applied `apply_after_minutes` later (default
15, at least 5), so you can correct it by writing again before then. The item's text quotes
the pull request and its review, which an outsider's change can steer: read what the agent
says it understood. While your words are being read, or after it asked you back, the
item's default option is not applied. Each reading is an agent run and
counts towards `limits.daily_runs` and `limits.daily_usd`.

## Screenshots of visible changes

Give the pipeline a command that starts your app and saves screenshots, and the pull
requests that change what users see come with pictures:

```yaml
stack:
  ui_paths: ["src/**/*.tsx", "src/**/*.css"]
  preview: "npm run screenshots"
```

The command runs in the executor's agent job after `stack.check`, only when the change
touches `stack.ui_paths`, with the environment variable `PIPELINE_PREVIEW_DIR` naming an
empty folder: save PNG, JPEG, GIF or WebP files there (a Playwright script that opens the
pages the change touches is typical). At most 6 images of up to 1 MB each, 2 MB in all, are
kept; anything else in the folder is ignored, and a command that fails costs the screenshots,
not the pull request. The images are saved on the branch `pipeline/previews` (your
`branch_prefix` followed by `previews`), which shares no history with your code, and shown at
the end of the pull request's description. The reviewer gets them with the code; a CLI that
can open images (Claude Code can) looks at them. The tick removes the screenshots of pull
requests closed more than 7 days ago by writing that branch anew.

- The command must end: stop the server it started before it exits, or the job waits for it
  until the checks' time limit and keeps no screenshots.
- If your CI runs on pushes to every branch, leave `pipeline/previews` out, or each saved
  screenshot starts a CI run.
- A branch rule that forbids force pushes or deleting branches under `pipeline/` also stops
  the clean-up: exempt `pipeline/previews` or the App.
- The screenshots are as visible as the repository: anyone who can read it can open them.

## What runs where and what it can access

The executor and the reviewer each run as **three jobs on three separate runners**. The
job that runs the agent never holds the bot's key, and the jobs that hold the bot's key
never run the agent or any code from your repository. (This came with `v0.2.0`: `v0.1.0`
still runs each of them as one job. See "Known gaps" below for what that means.)

| What | Where it runs | What it holds |
|---|---|---|
| Dispatcher (`pipeline-tick`) | A GitHub-hosted runner in your repository's Actions (`ubuntu-latest`, or `ubuntu-slim` with `hosted_runner: ubuntu-slim`; never one of yours) | The App key. No model key. Never runs the agent and never checks out a pull request's code. |
| Hooks of a round (`pipeline-tick-before`, `-after`; only with `round_hooks: true`) | GitHub-hosted runners, jobs of their own | No App key, no model key. Your hook's code from the default branch, the job's read-only token and, if you pass it, `PIPELINE_HOOK_SECRET`. |
| Executor and reviewer, job 1: `prepare` | Its own runner | The App key. No model key. Reads the issue and the pull request, decides whether the run may start, writes the work order (the prompt, the commits to start from). Runs the engine and git; nothing from your repository is executed. |
| Executor and reviewer, job 2: the agent | Its own runner: GitHub's, or one of yours (`PIPELINE_AGENT_RUNS_ON`) | The model credential of the CLI the role runs (the Anthropic key or subscription token, the OpenAI key, or the login of your machine's CLI), and the workflow's built-in token limited to reading this repository's contents (that is how it fetches the code). **No App key**: this job has nothing it could push, comment or merge with. Runs `stack.setup`, the agent, `stack.check` and `stack.preview`. |
| Executor and reviewer, job 3: `publish` | Its own runner | The App key. No model key. Takes what job 2 left, checks it, and writes to GitHub. Runs the engine and git; never the agent, never your code. |
| The engine's code | Checked out from the engine repository at the ref you pinned | Nothing of its own. No server, no telemetry. |

- **What crosses from the agent's job to the publishing job** is two files, and the
  publishing job treats both as written by a stranger:
  - for the executor, a git bundle. Only the *tree* (the files) is taken from it. The
    commit, its parents, its author and its message are made by the publishing job; the
    changed paths are read from that tree there, and the forbidden paths are checked there.
    Nothing from the bundle is checked out or run.
  - a small JSON result (the agent's summary, the usage figures, or why it stopped). It is
    cut down to the known fields, validated against the schema, and its text can not write
    one of the pipeline's hidden marks.
  For the reviewer there is no bundle, only the reviewer's structured output; the risk
  level by path, the list of changed paths and the base commit are measured by job 1.
- **The work order** goes from job 1 to job 3 as a file that the agent's runner could have
  replaced. Job 1 reports the file's SHA-256 through its job outputs, which other jobs
  cannot change, and job 3 refuses an order that does not match.
- **The built-in `GITHUB_TOKEN`** has `contents: read` in all three workflows. It checks
  out your repository and the engine, and in the agent's job the engine fetches the code
  with it. It cannot write anywhere.
- **Inside the agent's job** the engine still removes every `GITHUB_*`, `ACTIONS_*`, `GH_*`
  and `PIPELINE_*` variable, and anything named like a secret, from the agent's
  environment and from the shell commands of your config (`stack.setup`, `stack.check`,
  `stack.preview`).
  The job is **not a sandbox**: the agent can do there whatever your own test suite could.
  What that leaves open is in [Threat model and known gaps](#threat-model-and-known-gaps)
  below. Read it before you point the pipeline at a repository where strangers can write
  issues.
- **Text from issues and comments never reaches a shell.** The workflows pass only numbers
  to the engine, through environment variables, and the engine rejects anything that is not
  a whole number. Issue text goes to the agent inside the prompt, marked as untrusted.
- **Who can start work**: people who can label issues (triage access and up). **Who can
  answer decisions and release level-3 pull requests, and whose comments change what an issue
  asks for**: the `owners` in the config, or the repository's admins and maintainers if that
  list is empty.
- **What the agent cannot change**: the paths in `risk.forbidden` (by default the
  workflows, `.coteam/` and the agent instruction files). A change that touches them is
  refused by the publishing job before anything is pushed, and the App has no Workflows
  permission as a second lock.
- **Pull requests from forks** are ignored by all three workflows.
- **Where your code goes**: to the model provider's API (Anthropic's, and OpenAI's if you
  use Codex), as part of the agent's work, under your key and your agreement with that
  provider. Between the jobs, the work order (issue text and
  the prompt) and the result (the change) are stored for one day as artifacts of the
  workflow run, readable by whoever can read the repository's Actions. Nowhere else.
- **Third-party actions**: only `actions/checkout`, `actions/setup-node`,
  `actions/upload-artifact` and `actions/download-artifact`, referenced by major version.
  To pin them, and the engine, by commit SHA, fork the engine repository, pin them in its
  three reusable workflows, and point your callers (and `engine_repository`) at the fork.
  The Claude Code CLI is installed from npm at the exact version given by the
  `claude_code_version` input, the Codex CLI at `codex_version`, in the agent's job only,
  and only the one the role runs.

## Threat model and known gaps

Read this as a statement of design, not of experience: the pipeline has run on a few small
repositories set up to try it, and nobody has tried to attack it.

**What is assumed.** The agent reads text that an attacker may have written: an issue, a
comment, a file in the repository, the output of a test. Such text can talk the agent into
doing something else than the task (prompt injection). So the agent is treated as code that
may turn hostile in the middle of a run, and so is **the whole runner it ran on**: on
GitHub-hosted runners the job's user has passwordless `sudo`, so anything on that machine
(the engine's files, its memory, `git`, `node`) may have been read or replaced by the time
the job ends. The people who can label issues, the `owners`, the repository's admins, the
engine at the ref you pinned, GitHub and Anthropic are trusted.

**What the pipeline has to protect.**

1. The App's private key (`PIPELINE_APP_KEY`) and the tokens made from it. They can push
   to branches of this repository, comment, label, open, close and merge pull requests, set
   commit statuses (including the pipeline's own `pipeline/review`) and start workflows.
2. The model credential (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, or the login on a
   machine of yours).
3. The base branch: nothing should reach it that was not reviewed.

**What is in place.**

- *Only issues your team labelled are worked on.* A stranger's issue is not given to the
  agent until someone with triage access puts the work label on it. Comments by strangers
  are never taken as answers to decisions, and marks in comments are believed only from the
  pipeline's own login.
- *The bot's key is never on a machine the agent has touched.* The agent runs in a job of
  its own that holds no GitHub credential at all beyond a token that can read this
  repository's contents. The App key is given to two other jobs, on other runners, which
  never run the agent, never install its CLI and never execute anything from the
  repository. A job cannot read another job's secrets or memory.
- *The publishing job believes nothing the agent's job says.* It takes a git tree and a
  few fields of text. It makes the commit itself, with the parents the work order names;
  it rebuilds the tree through git's index, which refuses a tree no checkout may contain
  (a `.git` directory in it, a malformed tree); it reads the changed paths from the tree
  and applies the forbidden paths and the risk levels to them; it validates the structured output against the schema; it never checks
  the tree out, so no file of the change exists on that runner, let alone runs. A result
  that is missing or malformed ends the run as failed.
- *The work order cannot be swapped.* Its SHA-256 travels through the job outputs of the
  job that wrote it.
- *The agent's environment is scrubbed*, inside its own job as well: no `GITHUB_*`,
  `ACTIONS_*`, `GH_*`, `PIPELINE_*` variable and nothing named like a secret reaches the
  agent or the `stack.*` commands.
- *No token on a command line, in git's config or left on disk.* Tokens reach `git`
  through the environment of that child process only; the checkouts are made with
  `persist-credentials: false`.
- *A deny list in the agent's tools.* `git push`, `git commit`, `gh`, `curl`, `wget` and
  web access are refused by name. This stops accidents, not an attacker: any interpreter on
  the runner can open a network connection.
- *The bot key is scoped.* The App is installed on one repository, every token is minted
  for that repository only, and the App has no **Workflows**, **Secrets** or
  **Administration** permission: even with the key, workflow files cannot be changed and
  secrets cannot be read.
- *Forbidden paths.* A change that touches `risk.forbidden` (by default the workflows,
  `.coteam/` and the agent instruction files) is refused before anything is pushed. The
  config is always read from the base branch, never from a pull request.
- *Review and CI before a merge.* A second agent with read-only tools reviews the pull
  request; the paths decide the lowest risk level and the reviewer can only raise it; with
  `mode: on` nothing merges while a check of your CI has failed or is still running. The
  pipeline's own jobs are not counted as CI.

**Known gaps.**

- **The agent holds the model key, by necessity**, and the runner has network access. An
  agent that was talked into it can send the key anywhere. Use a key that is only for the
  pipeline, set a spend limit on it, and rotate it if a run looks wrong.
- **The agent's job can read your code and send it anywhere.** It has the checkout and a
  network. On a private repository, a successful prompt injection can leak the source.
- **What the agent's job reports about itself cannot be checked.** That the checks of
  `stack.check` passed, how many turns the agent took and what the run cost are its own
  word. So: your CI on the pull request is the test run that counts, not the executor's;
  and a hostile run could under-report its cost to the pipeline's budget. The spend limit
  on the key at Anthropic does not depend on the pipeline's arithmetic.
- **The reviewer reads what the executor wrote**, and the issue with the comments the
  executor was given, a stranger's among them. All of it is input to the reviewing agent and
  can try to talk it into approving. The path levels, your
  CI and (if you set them up) branch protection rules do not depend on the reviewer's opinion.
- **An engine that does not know its own login cannot tell its marks from typed ones.** It
  asks GitHub for the login; this is about the case that GitHub does not say and `PIPELINE_BOT`
  is not set (the log of `pipeline-tick` then says so). A decision that a stranger types on a
  pull request in the form of a mark then reaches the executor of a rework as a decision, also
  with `authorize.work.strict`. The reviewer gets it too, as background.
- **The agent's job shares what every job of a workflow run shares.** It can replace the
  run's artifacts (which is why the order is checked by digest and the result is treated
  as hostile) and it can write to the repository's Actions cache from a run on the base
  branch. If your own CI restores caches, a hostile run could plant one. The pipeline's
  own jobs use no cache.
- **`v0.1.0` does not have the three jobs.** There the agent runs in the same job and as
  the same OS user as the engine, which holds the App key in memory, and that user has
  passwordless `sudo`: an agent that digs for the key can get it. If you installed
  `v0.1.0`, upgrade (below).
- **On a machine of your own, the agent sits next to everything its user can read**, and
  the machine keeps what a run leaves behind: a later run of the agent can find what an
  earlier, hostile one planted, and so can a job of any other workflow that uses the same
  runner. The jobs that hold the bot's key never run there (the workflows pin them to
  GitHub's machines), so the key stays out of reach. Give the runner a user and a label of
  its own, keep credentials off it (`doctor --runner` looks for them), and prefer
  [ephemeral runners](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/autoscaling-with-self-hosted-runners#using-ephemeral-runners-for-autoscaling).
  The runner's own registration is readable by that user as well. (The lighter alternative
  to separate jobs, running the agent as a separate unprivileged OS user on one machine,
  was not built: with passwordless `sudo` on the hosted runners it would have protected
  nothing there.)
- **Codex has no list of refused commands.** Claude Code's executor is refused `git push`,
  `gh`, `curl` and `wget` by name (which a determined agent can get around); Codex's is not,
  because Codex has no such setting. Either way the job holds no token that can push.
- **Codex's reviewer may run without a sandbox.** Where Codex's read-only sandbox cannot
  start (GitHub's Linux machines among them), the reviewer can run any command in its
  job, including code from the pull request it reviews, next to the OpenAI key. The job
  holds no token that can write to GitHub, and only the reviewer's answer is used. Claude
  Code's reviewer is limited by its tool list on every machine.
- **A subscription login on your machine is a credential the agent can use.** The agent
  can spend your subscription's usage, and send its login elsewhere, the same way it can
  the API key. `limits.daily_runs` caps what the pipeline itself starts.

**Upgrading.** From `v0.1.0` up to `v0.8.0`: change the version in your three
workflow files (twice in each: `uses: ...@` and `engine_ref`). That is all `v0.8.1` needs
unless you use Codex (see [Use Codex](#use-codex-as-the-executor-or-the-reviewer)). From
before `v0.3.0`, the first round then opens the status board (create the `pipeline:board` label first, or let the
doctor's `--fix` do it; the tick creates it otherwise). To use a subscription token or a
machine of your own, also copy the `agent_runs_on:` line and the `secrets:` block of
`templates/workflows/pipeline-fix.yml` and `pipeline-review.yml` into yours; the doctor
says when a caller does not pass what you have set. `v0.5.0` adds optional config keys and
changes nothing you already have: `ci.base_checks`, `risk.forbidden_except_new`, and risk
rules that look at the diff (see `templates/pipeline.yml`); a failed CI job's log now goes
to the executor with the check; the per-role runner variables and the new Codex secrets need
the `v0.5.0` callers. `v0.6.0` adds optional keys that are all off by default:
`merge.require_up_to_date`, `issues.on_merge`, and `release` (see
[Merge only what is up to date](#merge-only-what-is-up-to-date),
[Keep issues open](#keep-issues-open-until-someone-has-checked-the-result) and
[Releases](#releases)); for release tracking add the `release:` trigger of the new tick template.
`v0.7.0` adds `answers.agent` (copy the new `pipeline-answer.yml` caller too; see
[Answer decision items in your own words](#answer-decision-items-in-your-own-words)) and
`stack.preview` (see [Screenshots of visible changes](#screenshots-of-visible-changes)),
both off by default. `v0.7.1` has no new keys: taking the work label off an open
issue now pauses the decision item about it instead of closing it (put the label back and it
carries on). `v0.8.0` adds optional keys, all off by default. These need no new caller:
`language`, `labels.work_also`, a chain of reviewers in `agents.reviewer`, `review.shadow`,
`hooks`, `ci.flaky_reruns`, `issues.followups`, `merge.act_on_recommendation`,
`review.people`, `models.strict`, `authorize.work` and `when: added` in a risk rule (see
[More than one reviewer](#more-than-one-reviewer-and-a-reviewer-of-your-own),
[A second opinion](#a-second-opinion-on-pull-requests-that-are-not-the-pipelines),
[Hooks](#hooks-rules-of-your-own), [A CI that fails now and then](#a-ci-that-fails-now-and-then),
[Follow-ups](#follow-ups-that-do-not-get-lost),
[Level 2 without waiting](#level-2-without-waiting),
[A review status](#a-review-status-on-pull-requests-people-open),
[Use Codex](#use-codex-as-the-executor-or-the-reviewer) for `models.strict`, and
`templates/pipeline.yml` for the last two); the hooks of a round also need
`round_hooks: true` in the tick caller, and `review.people` reviews a pull request as soon as
it is opened only with `opened` and `reopened` among the tick caller's `pull_request` types
(otherwise in a later round), both as in the new template. `labels.ask` and `labels.feature`
(see `templates/pipeline.yml`) need `owners` and a new caller: copy
`templates/workflows/pipeline-ask.yml` too. The `clock` command can start
rounds from a machine of your own ([A clock of your own](#a-clock-of-your-own)). `v0.8.1` has no
new keys: the reviewer is given the comments on the issue that the executor was given, and only
an owner's comments still change what an issue asks for; the executor used to go by everyone's
alike ([Write the first issue](#7-write-the-first-issue)). Which comments they were is recorded
when the executor pushes, so a pull request an earlier version wrote is reviewed without them,
as before, until the executor runs on it again.

**What to do with this:**

- On a **public repository**, read an outsider's issue before you label it: its text
  becomes instructions to the agent, which holds your model key and a copy of your code.
- Protect the base branch and require pull requests and your CI checks. Then nothing the
  pipeline pushes reaches the base branch without passing your CI. (A rule that requires
  an approving review from a person goes further, at the price of the bot no longer merging
  by itself.)
- Keep `mode: record` until you have watched the pipeline work, and do not add deploy
  keys, cloud credentials or production access to the pipeline's workflows.
- If a run looks wrong, rotate the model key it used (or log the machine's CLI out and in
  again). The App key was not on that machine.

## Known limits of 0.1

- **The code must be on GitHub**, and the repository must be allowed to run GitHub
  Actions on GitHub-hosted runners: the jobs that hold the bot's key run there. Only the
  agent's job can move to a machine of yours. Tests and deployment can live anywhere.
- **Private dependency registries**: the agent cannot see registry tokens. Secrets are
  kept out of the agent's environment and out of `stack.setup`, so a private npm, PyPI or
  container registry cannot be reached by the commands the pipeline runs. If your project
  cannot install without one, 0.1 is not for it yet.
- **Claude Code and Codex only.** Each role runs one of the two. Gemini and others are not
  supported yet.
- **English and Simplified Chinese.** `language: zh` in `.coteam/pipeline.yml` makes the pipeline
  write to people in Chinese and read spec issues in the Chinese format
  ([spec-format.zh.md](spec-format.zh.md)) besides the English one. The prompts, label names, run
  logs, the doctor and the command line stay English. Another language is one file in
  `cli/locales/`.
- **No acceptance testing yet.** The pipeline stops at the merge. Nothing checks the
  deployed result against the acceptance criteria; that is planned for a later version.
- **Conflicts go back to the agent.** A pull request that conflicts with the
  base branch is sent back to the executor, which resolves the conflict in a merge commit;
  when that does not work the pull request is put in front of an owner. A
  `hooks.resolve_conflict` of your own is tried first; when it resolves every file and the
  conflict was all that was wrong, no agent runs ([Hooks](#hooks-rules-of-your-own)).
- **One repository per installation.** Work that spans repositories is not coordinated.
- **Cost**: model usage is billed to your Anthropic (and OpenAI) key and runner minutes to
  your GitHub plan (private repositories). The limits in the config cap the first, not the
  second; for Codex, only by the number of runs.
- **Base branch = default branch** is the tested setup. Workflow files must be on the
  default branch for their triggers to work, and on `base` to be dispatched.
