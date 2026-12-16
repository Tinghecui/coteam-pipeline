// The scheduler role: one round. Gather the state of the repository, let core/plan.mjs decide
// (planTick, pure and tested), carry the plan out. It never runs the agent.
//
//   run({ dry }, io) -> { ok, mode, dry, counts, done, failures, skipped, notes, board?, plan? }
//   status({ json }, io) -> { ok, body }: the status board as the next round would write it,
//                         printed and not written (`main.mjs status`)
//
// `--dry` prints the plan as JSON and changes nothing. In mode "record" everything is done
// except merging and applying defaults. One action that fails does not stop the others: the
// role goes on, lists what failed and returns ok = false.
import { hasWorkLabel, reviewKind, shadowPrefix, workLabels } from "../core/config.mjs"
import { labeledEvents, strictWork } from "../core/authorize.mjs"
import { renderBoard, sameBoard } from "../core/board.mjs"
import { ciRuns } from "../core/decide.mjs"
import { findMarks, issueOfBranch, latestReview, markAuthors as authorsOf, parseMark, rowOfBranch, trustedComments } from "../core/marks.mjs"
import { specGateOn } from "../core/approval.mjs"
import { isGeneratedSpec } from "../core/features.mjs"
import { readSpec } from "./spec-gate.mjs"
import { parseRound, roundSummary } from "../core/hooks.mjs"
import { parseItem } from "../core/items.mjs"
import { GHOST_RUN_MS, FIX_WORKFLOW, REVIEW_WORKFLOW, emptyPlan, planTick } from "../core/plan.mjs"
import { parseSpec } from "../core/spec.mjs"
import { TICK_TEXT as TEXT } from "../core/text.mjs"
import { previewBranch } from "../core/previews.mjs"
import { globMatch, newestTag, trackOf } from "../core/release.mjs"
import { carryOver } from "../core/uptodate.mjs"
import { gatherAsks } from "./ask.mjs"
import { folders as previewFolders, prune as prunePreviews } from "./preview-store.mjs"

const MERGEABLE_TRIES = 3
const MERGEABLE_WAIT_S = 4

export const CLOSED_PR_DAYS = 7
const RUNS_PER_PAGE = 50
const CLOSED_PR_PAGES = 3

// User-visible wording: TICK_TEXT in cli/core/text.mjs.
export { TEXT }

// The order the lists are carried out in. Bookkeeping first, decisions next, then what
// follows from them; dispatches last, so a round that breaks half-way starts nothing it has
// not recorded.
export const ORDER = ["markRows", "applyAnswers", "applyDefaults", "carry", "merge", "update", "closeItems", "refreshItems", "labels", "closeIssues", "release", "released", "openItems", "nudges", "notices", "prune", "interpret", "dispatchAsk", "rerunChecks", "cancelRuns", "dispatchReview", "dispatchRework", "dispatchFix"]

// The GitHub Actions run of this repository a check run belongs to (0 = not one): what
// ci.flaky_reruns can run again.
export function actionsRun(check, repo) {
  const m = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/.exec(String(check?.details_url || ""))
  return m && repo && m[1].toLowerCase() === String(repo).toLowerCase() ? Number(m[2]) : 0
}
const names = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)
const firstLine = (e) => String(e?.message || e).split("\n")[0].slice(0, 300)
const slimComment = (c) => ({ id: c.id, body: c.body || "", created_at: c.created_at, updated_at: c.updated_at || c.created_at, user: { login: c.user?.login || "" } })
const slimRun = (r) => ({ id: r.id, status: r.status, conclusion: r.conclusion || null, created_at: r.created_at, display_title: r.display_title || r.name || "", html_url: r.html_url || "" })

// ---------- gather ----------

// A branch or tag name in a URL path: each part encoded, the slashes kept.
const refPath = (name) => String(name).split("/").map(encodeURIComponent).join("/")

// merge.require_up_to_date: the newest review is of an earlier commit. Did the head only merge
// the base branch into that commit (then the review carries over)? null = not that case.
async function carryFacts(gh, config, { comments, sha, authors }) {
  const latest = latestReview(trustedComments(comments, authors))
  if (!latest || !latest.sha || latest.sha === sha) return null
  const from = latest.sha
  const status = ((await gh.get(`commits/${from}/status?per_page=100`))?.statuses || []).find((s) => s.context === config.status_context)
  if (!status) return null
  // Without the pipeline's login a review comment counts only when its status names it.
  if (!authors && !String(status.target_url || "").endsWith(`#issuecomment-${latest.id}`)) return null
  const parents = ((await gh.get(`commits/${sha}`))?.parents || []).map((p) => p.sha)
  if (parents.length !== 2 || parents[0] !== from) return null
  const facts = {
    from,
    mark: parseMark("review", comments.find((c) => c.id === latest.id)?.body) || {},
    status: { state: status.state, description: status.description || "", target_url: status.target_url || "" },
  }
  try {
    const files = async (a, b) => (await gh.get(`compare/${a}...${b}`))?.files
    // The commit merged in is the base branch's own: the base is that commit or ahead of it.
    const onBase = ["identical", "ahead"].includes((await gh.get(`compare/${parents[1]}...${refPath(config.base)}`))?.status)
    if (!onBase) return { ...facts, ok: false, why: "not-update" }
    return { ...facts, ...carryOver({ reviewed: from, head: sha, parents, onBase, before: await files(parents[1], from), after: await files(parents[1], sha), incoming: await files(from, sha) }) }
  } catch {
    return { ...facts, ok: false, why: "unreadable" }
  }
}

// Everything planTick needs (the shape is documented at the top of core/plan.mjs).
// Reads that the plan cannot do without throw: a round planned on half the state could
// dispatch work that is already going. Reads it can do without are noted in `problems`.
export async function gather(io) {
  const { gh, config } = io
  const L = config.labels
  const prefix = config.branch_prefix
  const now = io.now()
  const problems = []
  const comments = async (n) => (await gh.list(`issues/${n}/comments?per_page=100`)).map(slimComment)
  const label = (name) => encodeURIComponent(name)
  // io.botLogin is worked out by the io layer (cli/io/real.mjs: PIPELINE_BOT, the app's
  // slug, or GET /user); the executor and the reviewer go by the same value.
  const markAuthors = authorsOf(io.botLogin, io.env?.PIPELINE_BOT)

  // ---- the folders on the screenshots branch (stack.preview) ----
  // Read before the pull requests: a folder seen here was saved after its pull request was
  // opened, so that pull request is in the lists below, and only theirs are kept.
  let previews = null
  if (String(config.stack?.preview || "").trim()) {
    const branch = previewBranch(config)
    try {
      previews = { branch, folders: await previewFolders(gh, branch) }
    } catch (e) {
      problems.push(TEXT.previewsUnreadable(branch, firstLine(e)))
    }
  }

  // ---- work issues ----
  const issues = []
  // One list per work label (GitHub's `labels=a,b` means both), an issue carrying two counted once.
  const labelled = new Map()
  for (const l of workLabels(config)) for (const i of await gh.list(`issues?state=open&labels=${label(l)}&per_page=100`)) if (!i.pull_request) labelled.set(i.number, i)
  for (const i of labelled.values()) {
    const issue = { number: i.number, title: i.title || "", body: i.body || "", labels: names(i.labels), state_reason: i.state_reason || null, created_at: i.created_at, user: { login: i.user?.login || "" }, comments: await comments(i.number) }
    // authorize.work.strict, or a spec drafted from a feature request (core/approval.mjs): who
    // put the work labels on (whether that counts is the plan's call).
    if (strictWork(config) || (specGateOn(config) && isGeneratedSpec(issue, markAuthors))) {
      try {
        issue.labeled = labeledEvents(await gh.list(`issues/${i.number}/events?per_page=100`), workLabels(config))
      } catch (e) {
        issue.labeled = null
        problems.push(TEXT.noLabelEvents(i.number, firstLine(e)))
      }
    }
    // issues.on_merge "verify": finished before, the label not on. Did a person take it off?
    if (config.issues?.on_merge === "verify" && !issue.labels.includes(L.verify) && findMarks("finished", trustedComments(issue.comments, markAuthors)).some((k) => k.verify === true)) {
      try {
        const off = (await gh.list(`issues/${i.number}/events?per_page=100`)).filter((e) => e.event === "unlabeled" && e.label?.name === L.verify).pop()
        issue.verifyRemoved = off?.created_at || null
      } catch {
        issue.verifyRemoved = false
      }
    }
    issues.push(issue)
  }

  // ---- open PRs on the prefix, from this repository only ----
  // A fork can name its branch anything; only a branch of this repository is the pipeline's.
  const ours = (p) => issueOfBranch(p.head?.ref, prefix) > 0 && (!p.head?.repo || !p.base?.repo || p.head.repo.full_name === p.base.repo.full_name)
  const prs = []
  const openPrs = await gh.list("pulls?state=open&per_page=100")
  // Everybody else's open pull requests, from the same list: the plan reads their title and
  // body for "Fixes #n" of a work issue (a person has taken it). No call of their own.
  const otherPrs = openPrs.filter((p) => !ours(p)).map((p) => ({ number: p.number, title: p.title || "", body: p.body || "", head: { ref: p.head?.ref || "" } }))
  // review.shadow: pull requests on those prefixes get a review as a second opinion. Their
  // comments say whether this head has one.
  const shadowPrs = []
  for (const p of openPrs) {
    if (ours(p) || p.draft || !shadowPrefix(p.head?.ref, config) || p.base?.ref !== config.base) continue
    if (p.head?.repo && p.base?.repo && p.head.repo.full_name !== p.base.repo.full_name) continue
    shadowPrs.push({ number: p.number, head: { ref: p.head.ref, sha: p.head.sha || "" }, comments: await comments(p.number) })
  }
  // review.people: every other pull request of this repository into the base branch, once it
  // is ready, gets the review as its commit status. A head without a repository is nobody's.
  const sameRepo = (p) => Boolean(p.head?.repo?.full_name && p.base?.repo?.full_name) && p.head.repo.full_name.toLowerCase() === p.base.repo.full_name.toLowerCase()
  const isPeople = (p) => !p.draft && reviewKind(p.head?.ref, config) === "people" && p.base?.ref === config.base && sameRepo(p)
  const peoplePrs = await Promise.all(openPrs.filter(isPeople).map(async (p) => ({ number: p.number, head: { ref: p.head.ref, sha: p.head.sha || "" }, comments: await comments(p.number) })))
  for (const p of openPrs.filter(ours)) {
    // The list does not say whether the PR can be merged; the single PR does.
    // `mergeable` is null while GitHub computes it in the background, which it starts on
    // this very read; that happens after every push to the base branch. Waiting a few
    // seconds here saves a whole round: the next event may not come for half an hour.
    let full = await gh.get(`pulls/${p.number}`)
    for (let i = 0; i < MERGEABLE_TRIES && full.mergeable == null && full.state === "open"; i++) {
      io.proc.run("sleep", [String(MERGEABLE_WAIT_S)])
      full = await gh.get(`pulls/${p.number}`)
    }
    const sha = full.head?.sha || p.head?.sha || ""
    const status = sha ? await gh.get(`commits/${sha}/status?per_page=100`) : { statuses: [] }
    const checks = sha ? await gh.get(`commits/${sha}/check-runs?filter=latest&per_page=100`) : { check_runs: [] }
    const labels = names(full.labels || p.labels)
    let approved = null
    if (labels.includes(L.approved)) {
      try {
        const ev = (await gh.list(`issues/${p.number}/events?per_page=100`)).filter((e) => e.event === "labeled" && e.label?.name === L.approved).pop()
        if (ev) approved = { by: ev.actor?.login || "", at: ev.created_at }
      } catch {
        problems.push(TEXT.noEvents(p.number))
      }
    }
    const prComments = await comments(p.number)
    // merge.require_up_to_date: how far behind the base the head is, and whether an earlier review carries over.
    const upToDate = {}
    if (config.merge?.require_up_to_date && sha) {
      try {
        const behind = Number((await gh.get(`compare/${refPath(config.base)}...${sha}`))?.behind_by)
        upToDate.behind = Number.isInteger(behind) ? behind : null
      } catch (e) {
        upToDate.behind = null
        problems.push(TEXT.noCompare(p.number, firstLine(e)))
      }
      try {
        upToDate.carry = await carryFacts(gh, config, { comments: prComments, sha, authors: markAuthors })
      } catch (e) {
        upToDate.carry = null
        problems.push(TEXT.noCompare(p.number, firstLine(e)))
      }
    }
    prs.push({
      number: p.number,
      title: full.title || p.title || "",
      body: full.body || "",
      draft: Boolean(full.draft),
      node_id: full.node_id || p.node_id || "",
      labels,
      head: { ref: full.head?.ref || p.head?.ref, sha },
      mergeable: full.mergeable ?? null,
      mergeable_state: full.mergeable_state || "",
      comments: prComments,
      statuses: (status?.statuses || []).map((s) => ({ context: s.context, state: s.state, description: s.description || "", target_url: s.target_url || "", created_at: s.created_at, updated_at: s.updated_at })),
      // Without the pipeline's own jobs: this very round's check run sits on the head when a
      // pull request event started it, and it is not the repository's CI.
      checkRuns: ciRuns(checks?.check_runs).map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion || null, ...(actionsRun(r, gh.repo) ? { run: actionsRun(r, gh.repo) } : {}) })),
      approved,
      ...upToDate,
    })
  }

  // ---- labels.feature: the drafted spec of a pipeline pull request on a row whose issue is not a
  // work issue now (the label taken off, closed, gone, not readable): the plan holds it (core/approval.mjs) ----
  const specs = []
  if (specGateOn(config))
    for (const p of prs) {
      const n = issueOfBranch(p.head?.ref, prefix)
      if (!rowOfBranch(p.head?.ref, prefix) || issues.some((i) => i.number === n) || specs.some((s) => s.number === n)) continue
      const s = readSpec(gh, n, config, markAuthors)
      if (s) specs.push({ ...s, issue: undefined })
    }

  // ---- PRs closed lately (merged or not) ----
  const cutoff = new Date(now.getTime() - CLOSED_PR_DAYS * 86400000).toISOString()
  const closedPrs = []
  for (let page = 1; page <= CLOSED_PR_PAGES; page++) {
    const list = (await gh.get(`pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)) || []
    for (const p of list) {
      if (ours(p) && String(p.closed_at || "") >= cutoff) closedPrs.push({ number: p.number, title: p.title || "", head: { ref: p.head?.ref, sha: p.head?.sha }, merged_at: p.merged_at || null, merge_commit_sha: p.merge_commit_sha || null, closed_at: p.closed_at, labels: names(p.labels) })
    }
    if (list.length < 100 || String(list[list.length - 1].updated_at || "") < cutoff) break
  }

  // ---- releases (release.track): the newest release, and which merged pull requests it contains ----
  let release = null
  const track = trackOf(config)
  if (track) {
    try {
      // The tags under the pattern's fixed beginning, in one listing.
      const fixed = track.split("*")[0]
      const tags = (await gh.list(fixed ? `git/matching-refs/tags/${refPath(fixed)}` : "git/matching-refs/tags")).map((r) => String(r.ref || "").replace(/^refs\/tags\//, "")).filter((t) => globMatch(track, t))
      const latest = newestTag(tags, track)
      release = { latest, tags: tags.length, contained: {}, releasedIn: {}, tries: {} }
      // A tag made more than an hour before a merge cannot contain it: no comparison needed.
      const latestAt = latest ? String((await gh.get(`commits/${refPath(latest)}`))?.commit?.committer?.date || "") : ""
      for (const p of closedPrs.filter((x) => x.merged_at && x.merge_commit_sha)) {
        if (p.labels.includes(L.released)) {
          const said = findMarks("released", trustedComments(await comments(p.number), markAuthors)).pop()
          release.releasedIn[p.number] = String(said?.tag || "")
          continue
        }
        if (!latest || (latestAt && Date.parse(latestAt) < Date.parse(p.merged_at) - 3600000)) release.contained[p.number] = false
        else {
          const c = await gh.get(`compare/${refPath(latest)}...${p.merge_commit_sha}`)
          release.contained[p.number] = c?.status === "behind" || c?.status === "identical"
        }
        // Releases the pipeline tried to make with this PR in them (release.tag): a release
        // that GitHub keeps refusing is not asked for again every round.
        if (!release.contained[p.number] && config.release?.tag)
          for (const k of findMarks("release-try", trustedComments(await comments(p.number), markAuthors))) release.tries[k.tag] = (release.tries[k.tag] || 0) + 1
      }
    } catch (e) {
      problems.push(TEXT.noTags(firstLine(e)))
      release = null
    }
  }

  // ---- decision items: the open ones with their comments, the lately closed ones without ----
  const slimItem = (i, cs) => ({ number: i.number, title: i.title || "", body: i.body || "", state: i.state, created_at: i.created_at, user: { login: i.user?.login || "" }, comments: cs })
  const items = []
  for (const i of (await gh.list(`issues?state=open&labels=${label(L.decide)}&per_page=100`)).filter((x) => !x.pull_request)) items.push(slimItem(i, await comments(i.number)))
  for (const i of ((await gh.get(`issues?state=closed&labels=${label(L.decide)}&since=${cutoff}&per_page=100`)) || []).filter((x) => !x.pull_request)) items.push(slimItem(i, []))
  // An open item about an issue that is not in the work list: is the issue closed, or is it
  // open with the work label taken off? The second is a pause, and the item is kept for it.
  // Unreadable counts as paused: an item closed by mistake is not asked again.
  const pausedIssues = []
  for (const it of items.filter((i) => i.state === "open")) {
    const meta = parseItem(it)
    const n = meta?.kind === "stuck" ? Number(meta.issue) : 0
    if (!n || issues.some((i) => i.number === n) || pausedIssues.includes(n)) continue
    try {
      const i = await gh.get(`issues/${n}`)
      if (i && !i.pull_request && i.state === "open" && !hasWorkLabel(names(i.labels), config)) pausedIssues.push(n)
    } catch (e) {
      pausedIssues.push(n)
      problems.push(TEXT.noIssue(n, firstLine(e)))
    }
  }

  // ---- the ledger: without it no budget can be checked ----
  const ledger = await io.ledger.read()

  // ---- workflow runs: not readable = nothing of that kind is dispatched ----
  const runsOf = async (workflow) => {
    try {
      const all = ((await gh.get(`actions/workflows/${workflow}/runs?per_page=${RUNS_PER_PAGE}`))?.workflow_runs || []).map(slimRun)
      for (const r of all) {
        // Queued for a long time: has it any job at all? A run without one is a ghost.
        if (r.status !== "queued" || now.getTime() - Date.parse(r.created_at) <= GHOST_RUN_MS) continue
        try {
          r.jobs = Number((await gh.get(`actions/runs/${r.id}/jobs?per_page=1`))?.total_count ?? 0)
        } catch {
          // unknown: planTick falls back to the run's title
        }
      }
      return all
    } catch (e) {
      problems.push(`${workflow}: ${firstLine(e)}`)
      return null
    }
  }
  const runs = { fix: await runsOf(FIX_WORKFLOW), review: await runsOf(REVIEW_WORKFLOW) }

  // ---- who may answer, when the config names nobody ----
  let maintainers = []
  if (!(config.owners || []).length) {
    try {
      maintainers = (await gh.list("collaborators?per_page=100")).filter((u) => u.permissions?.admin || u.permissions?.maintain).map((u) => u.login)
    } catch (e) {
      problems.push(`collaborators: ${firstLine(e)}`)
    }
    if (!maintainers.length) {
      // A token that may not list collaborators: a repository owned by a person has that person.
      try {
        const repo = await gh.get(`/repos/${gh.repo}`)
        if (repo?.owner?.type === "User" && repo.owner.login) maintainers = [repo.owner.login]
      } catch (e) {
        problems.push(`repository: ${firstLine(e)}`)
      }
    }
  }

  // ---- whose marks count ----
  if (!markAuthors) problems.push(TEXT.noBot)

  // ---- "#123" dependencies in split tables: done when closed (a PR: merged) ----
  const refsDone = {}
  for (const i of issues) {
    const spec = parseSpec(i.body)
    if (!spec.isSpec || spec.problems.length) continue
    for (const n of spec.rows.flatMap((r) => r.deps.filter((d) => d && typeof d === "object").map((d) => d.pr))) {
      if (n in refsDone) continue
      try {
        const x = await gh.get(`issues/${n}`)
        refsDone[n] = Boolean(x && x.state === "closed" && (!x.pull_request || x.pull_request.merged_at))
      } catch {
        refsDone[n] = false
      }
    }
  }

  // ---- the status board: the oldest open one the pipeline itself opened ----
  let board = null
  if (config.board) {
    try {
      const mine = (await gh.list(`issues?state=open&labels=${label(L.board)}&per_page=100`)).filter((x) => !x.pull_request && (!markAuthors || markAuthors.map((a) => a.toLowerCase()).includes(String(x.user?.login || "").toLowerCase())))
      const first = mine.sort((a, b) => a.number - b.number)[0]
      if (first) board = { number: first.number, body: first.body || "" }
    } catch (e) {
      problems.push(TEXT.boardUnreadable(firstLine(e)))
      board = { unreadable: true }
    }
  }

  const fromEnv = String(io.env?.PIPELINE_HAS_CHECKS || "").toLowerCase()
  const repoHasChecks = ["true", "1", "yes"].includes(fromEnv) ? true : ["false", "0", "no"].includes(fromEnv) ? false : null
  // What the round_before hook said, handed over by its job as data (never run here).
  const round = parseRound(io.env?.PIPELINE_ROUND, { expected: /^true$/i.test(String(io.env?.PIPELINE_ROUND_HOOKS || "")) })
  // ---- questions about the code (labels.ask; nothing is read when it is not set) ----
  const asks = await gatherAsks(io, problems)
  return { state: { issues, prs, otherPrs, shadowPrs, peoplePrs, closedPrs, items, pausedIssues, ledger, runs, maintainers, markAuthors, repoHasChecks, refsDone, release, previews, round, asks, specs }, problems, board }
}

// ---------- execute ----------

// One step of a plan entry (the vocabulary is documented at the top of core/plan.mjs).
async function step(a, { gh, config }, before) {
  switch (a.do) {
    case "comment":
      return gh.post(`issues/${a.on}/comments`, { body: a.body })
    case "status": {
      const url = a.link === "comment" ? before?.html_url : ""
      return gh.post(`statuses/${a.sha}`, { state: a.state, context: a.context, description: a.description, ...(url ? { target_url: url } : {}) })
    }
    case "label":
      if (a.add) return gh.post(`issues/${a.on}/labels`, { labels: [a.add] })
      return gh.del(`issues/${a.on}/labels/${encodeURIComponent(a.remove)}`)
    case "ready": {
      const node = a.node || (await gh.get(`pulls/${a.pr}`))?.node_id
      const res = await gh.graphql("mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number } } }", { id: node })
      if (res?.errors?.length) throw new Error(`markPullRequestReadyForReview: ${res.errors.map((e) => e.message).join("; ")}`)
      return res
    }
    case "closePr":
      return gh.patch(`pulls/${a.pr}`, { state: "closed" })
    case "closeIssue":
      return gh.patch(`issues/${a.issue}`, { state: "closed", state_reason: a.reason || "completed" })
    case "editIssue":
      return gh.patch(`issues/${a.issue}`, { title: a.title, body: a.body })
    case "openIssue":
      return gh.post("issues", { title: a.title, body: a.body, labels: a.labels })
    case "dispatch":
      return gh.dispatch(a.workflow, config.base, a.inputs)
    case "rerunFailed":
      return gh.post(`actions/runs/${a.run}/rerun-failed-jobs`)
    case "cancelRun":
      try {
        return await gh.post(`actions/runs/${a.run}/cancel`)
      } catch (e) {
        // Already over or already being cancelled: that is what was wanted.
        if (/409|Cannot cancel/i.test(String(e?.message || e))) return null
        throw e
      }
    case "merge":
      return gh.put(`pulls/${a.pr}/merge`, { merge_method: a.method, sha: a.sha })
    case "release":
      return gh.post("releases", { tag_name: a.tag, target_commitish: a.target, name: a.tag, body: a.body })
    case "updateBranch":
      return gh.put(`pulls/${a.pr}/update-branch`, { expected_head_sha: a.sha })
    case "prunePreviews":
      return prunePreviews(gh, a.branch, a.drop)
    default:
      throw new Error(`unknown plan step "${a.do}"`)
  }
}

// Carry the plan out. -> { done: [what], failures: [{ list, what, step, error }], skipped: [{ list, what, why }] }
export async function execute(plan, io) {
  const { config } = io
  const done = []
  const failures = []
  const skipped = []
  // What could not be recorded: nothing that follows from it may run.
  const failed = { items: new Set(), prs: new Set(), issues: new Set(), marks: new Set() }
  const skip = (list, what, why) => {
    skipped.push({ list, what, why })
    io.log(TEXT.skipped(what, why))
  }
  let labelEnsured = false
  for (const list of ORDER) {
    for (const entry of plan[list] || []) {
      const what = TEXT.what[list](entry)
      if (config.mode !== "on" && (list === "merge" || list === "applyDefaults" || list === "release")) {
        skip(list, what, TEXT.why.record)
        continue
      }
      const follows = list === "merge" || list === "update" || list === "dispatchRework" || list === "dispatchFix"
      if (follows && ((entry.item && failed.items.has(entry.item)) || (entry.pr && failed.prs.has(entry.pr)) || (!entry.pr && failed.issues.has(entry.issue)))) {
        skip(list, what, TEXT.why.answerFailed)
        continue
      }
      if (list === "closeIssues" && failed.marks.has(entry.issue)) {
        skip(list, what, TEXT.why.markFailed)
        continue
      }
      if (list === "openItems" && !labelEnsured) {
        labelEnsured = true
        try {
          await io.gh.post("labels", { name: config.labels.decide, color: "d93f0b", description: TEXT.decideLabel })
        } catch {
          // it exists already
        }
      }
      let at = ""
      try {
        let last = null
        for (const a of entry.actions || []) {
          at = a.do
          last = await step(a, io, last)
        }
        done.push(what)
        io.log(TEXT.did(what))
      } catch (e) {
        const error = firstLine(e)
        failures.push({ list, what, step: at, error })
        io.log(TEXT.failed(what, error))
        if (list === "applyAnswers" || list === "applyDefaults") {
          if (entry.item) failed.items.add(entry.item)
          if (entry.pr) failed.prs.add(entry.pr)
          if (entry.issue) failed.issues.add(entry.issue)
        }
        if (list === "markRows") failed.marks.add(entry.issue)
      }
    }
  }
  return { done, failures, skipped }
}

// ---------- the status board ----------

const runUrlOf = (env) => (env?.GITHUB_RUN_ID && env?.GITHUB_REPOSITORY ? `${String(env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "")}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : "")

// Write the board when what it says changed. -> "created" | "updated" | "same" | "off" | an error line.
// A board that cannot be written is said in the log and does not fail the round: it is a view, the work goes on without it.
export async function writeBoard(plan, existing, io, { failures = 0 } = {}) {
  const { config, gh } = io
  if (!config.board) return "off"
  if (existing?.unreadable) return "unreadable"
  const body = renderBoard({ plan, config, now: io.now(), runUrl: runUrlOf(io.env), failures })
  try {
    if (existing?.number) {
      if (sameBoard(existing.body, body)) return "same"
      await gh.patch(`issues/${existing.number}`, { body })
      return "updated"
    }
    try {
      await gh.post("labels", { name: config.labels.board, color: "c2e0c6", description: TEXT.boardLabel })
    } catch {
      // it exists already
    }
    await gh.post("issues", { title: TEXT.boardTitle, body, labels: [config.labels.board] })
    return "created"
  } catch (e) {
    return TEXT.boardFailed(firstLine(e))
  }
}

// The board as the next round would write it, without writing anything.
export async function status(opts, io) {
  const { config } = io
  if (config.mode === "off") {
    io.log(TEXT.off)
    return { ok: true, body: "" }
  }
  const { state, problems } = await gather(io)
  const plan = planTick(state, config, io.now())
  plan.notes = [...problems, ...plan.notes]
  if (opts?.json) {
    io.log(JSON.stringify({ board: plan.board, held: plan.held, spentToday: plan.spentToday, runsToday: plan.runsToday, cooldown: plan.cooldown, notes: plan.notes }, null, 2))
    return { ok: true }
  }
  const body = renderBoard({ plan, config, now: io.now() })
  io.log(body)
  return { ok: true, body }
}

// ---------- run ----------

const countsOf = (plan) => Object.fromEntries(ORDER.map((k) => [k, (plan[k] || []).length]))

export async function run(opts, io) {
  const dry = Boolean(opts?.dry)
  const { config } = io
  if (config.mode === "off") {
    const plan = emptyPlan("off")
    io.log(dry ? JSON.stringify(plan, null, 2) : TEXT.off)
    return { ok: true, mode: "off", dry, counts: countsOf(plan), done: [], failures: [], skipped: [], notes: [], ...(dry ? { plan } : {}) }
  }
  let gathered
  try {
    gathered = await gather(io)
  } catch (e) {
    io.log(TEXT.gatherFailed(firstLine(e)))
    return { ok: false, mode: config.mode, dry, error: firstLine(e), counts: {}, done: [], failures: [{ list: "gather", what: "read the repository state", step: "gather", error: firstLine(e) }], skipped: [], notes: [] }
  }
  const { state, problems, board } = gathered
  const plan = planTick(state, config, io.now())
  const notes = [...problems, ...plan.notes]
  const counts = countsOf(plan)
  if (dry) {
    io.log(JSON.stringify({ ...plan, notes }, null, 2))
    io.log(TEXT.dryRun)
    return { ok: true, mode: config.mode, dry, counts, done: [], failures: [], skipped: [], notes, plan }
  }
  io.log(TEXT.gathered({ issues: state.issues.length, prs: state.prs.length, items: state.items.filter((i) => i.state === "open").length, running: plan.running.length }))
  io.log(TEXT.planned(config.mode, counts))
  for (const line of notes) io.log(TEXT.note(line))
  const { done, failures, skipped } = await execute(plan, io)
  io.log(TEXT.result(done.length, failures.length))
  // hooks.round_after: what this round did, for the job that runs the hook (no key there).
  // Written only when there is something to tell, so that a quiet round starts no job.
  const tell = String(io.env?.PIPELINE_ROUND_OUT || "")
  if (tell && config.hooks?.round_after && (done.length || failures.length)) {
    try {
      io.fs.write(tell, roundSummary(plan, { mode: config.mode, done, failures }))
    } catch (e) {
      io.log(TEXT.failed("write the summary for the round_after hook", firstLine(e)))
    }
  }
  const boardWritten = await writeBoard({ ...plan, notes }, board, io, { failures: failures.length })
  if (boardWritten !== "off") io.log(TEXT.board(boardWritten))
  return { ok: failures.length === 0, mode: config.mode, dry, counts, done, failures, skipped, notes, board: boardWritten }
}
