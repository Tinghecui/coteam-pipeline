// The reviewer role: judge one pipeline PR and write the verdict back to GitHub.
//
// Three parts, each a job of its own on a machine of its own (cli/core/handoff.mjs):
//   prepare  load the PR -> fetch its merge ref (base + PR) into a temp dir -> path level
//            and diff stat -> issue / spec row from the branch name -> prompt. Holds the
//            bot's credential; reads the code with git, runs none of it, starts no agent.
//   agent    check the same merge commit out -> agent with read-only tools -> its
//            structured output. Holds no credential that can write to GitHub.
//   publish  validate -> reviewDecision -> one PR comment with the `review` mark, the
//            commit status, the level label -> ledger line. Holds the bot's credential;
//            no code and no agent.
// `run` does the three in one process (trials on a person's machine, and the tests).
//
// Security. The agent reads untrusted text (the PR, the issue, the code). It gets read-only
// tools, and its job has nothing to write to GitHub with; every write happens in another
// job, from its structured output only, and that output is cleaned and validated first. The
// path level, the changed paths and the base commit named in the verdict are worked out by
// `prepare`, not reported by the agent's job. The rules the PR is judged by are not the PR's
// to change: the config is io.config (read from the base branch) and the prompt and schema
// come from io.home (the engine's checkout), never from the PR's checkout.
import { PEOPLE_RETRIES, REVIEW_RETRIES, peopleDecision, reviewDecision, validateReview } from "../core/decide.mjs"
import { cleanResult, orderId } from "../core/handoff.mjs"
import { budget } from "../core/ledger.mjs"
import { reviewKind, shadowPrefix } from "../core/config.mjs"
import { applyReviewExtra } from "../core/hooks.mjs"
import { believedReviews, findMarks, issueOfBranch, latestReview, markAuthors, rowOfBranch, trustedComments } from "../core/marks.mjs"
import { classifyPaths, nameStatus, pathLevel, withPatches } from "../core/policy.mjs"
import { cleanPreviews, PREVIEW_DIR, previewBranch, previewFolder } from "../core/previews.mjs"
import { buildReviewPrompt } from "../core/prompts.mjs"
import { reviewComment, TEXT } from "../core/review-comment.mjs"
import { modelCheck, modelId, pickIndependent, pickReviewer, reviewerChain } from "../core/reviewers.mjs"
import { parseSpec } from "../core/spec.mjs"
import { load as loadShots } from "./preview-store.mjs"
import { specHold } from "./spec-gate.mjs"
import { commentsGiven } from "./thread.mjs"

// A diff larger than this is not given to the reviewer: it could not read all of it, and a
// verdict on half a diff is worse than none. An owner looks instead.
export const MAX_DIFF_BYTES = 1500000
export const MAX_TURNS = 80
// review.independent: the lowest level of a change that its own author's CLI reviewed.
export const SAME_AUTHOR_LEVEL = 2
// History the reviewer can look into with git log / git blame.
const FETCH_DEPTH = 200
const MERGE_REF = "refs/pipeline/merge"
// "Fixes #12" in a pull request's description: the issue a second opinion is checked against.
const CLOSES = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?):?\s+#(\d+)\b/i
const MERGE_TRIES = 4
const LEVEL_COLORS = ["0e8a16", "fbca04", "d93f0b", "b60205"]

const short = (sha) => String(sha || "").slice(0, 9)
const firstLine = (e) => String(e?.message || e).split("\n")[0].slice(0, 300)
const labelNames = (pr) => (pr.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)

// GitHub builds refs/pull/N/merge in the background and only when the PR merges cleanly.
// The ref counts only if its second parent is the head we are reviewing (it may still be
// the merge of an older head). -> true when it is checked out in git.cwd.
function fetchMerge(io, git, pr) {
  for (let i = 0; i < MERGE_TRIES; i++) {
    const f = git.tryRemote(["fetch", "-q", "--no-tags", `--depth=${FETCH_DEPTH}`, git.url, `+refs/pull/${pr.number}/merge:${MERGE_REF}`])
    if (f.rc === 0 && git.try(["rev-parse", "-q", "--verify", `${MERGE_REF}^2`]).stdout.trim() === pr.head.sha) return true
    if (i === MERGE_TRIES - 1) break
    // Reading the PR asks GitHub to compute mergeability (and the merge ref) again.
    try {
      io.gh.get(`pulls/${pr.number}`)
    } catch {}
    io.proc.run("sleep", ["5"])
  }
  return false
}

// The model the executor was expected to run when it pushed head `sha` of pull request `pr`: the
// `expected` of the ledger line of that run (a pull request opened or reworked). A head
// hooks.resolve_conflict made holds no code of its own: its writer is the one of the head it was
// made `from`. "" when no line says: then who wrote this head is not known.
function writtenBy(entries, pr, sha) {
  const pushed = (entries || []).filter((e) => e?.role === "executor" && Number(e.pr) === pr && (e.outcome === "pr" || e.outcome === "rework") && typeof e.head === "string" && e.head)
  const seen = new Set()
  for (let head = sha; head && !seen.has(head); ) {
    seen.add(head)
    const line = pushed.findLast((e) => e.head === head)
    if (!line) return ""
    if (line.by !== "hook") return String(line.expected || "")
    head = String(line.from || "")
  }
  return ""
}

// The models a reviewer's CLI reported that the review comment names (all of them are checked).
const SHOWN_MODELS = 8

// Text from the agent's job that ends up in a comment or a status: one line, and not able to
// write a mark (marks are HTML comments, believed by who posted them).
const plain = (s) => String(s || "").replace(/\s+/g, " ").replace(/<!--/g, "&lt;!--").trim().slice(0, 300)

// Everything that writes: the status, the comment, the ledger line, and the two ways a
// review ends (`fail`: it did not happen; `conclude`: there is a verdict).
// o: { pr, sha, issue, row, dry, run, runUrl, failedBefore, link, skipped } — the same fields an
// order carries. link: the reviewer of this run (reviewers.pickReviewer; set by `prepare`
// once the ledger is read, so it is looked at when something is written, not before).
function writer(io, o) {
  const config = io.config
  const gh = io.gh
  const { pr: number, sha, dry, run, runUrl } = o
  const chain = reviewerChain(config)
  const linkOf = () => o.link || chain[0]
  const modelOf = (usage, ran = true) => usage?.models?.[0] || (ran ? linkOf().model : "")
  // Who reviewed is said only where there is more than one who could have.
  const who = () => (chain.length > 1 ? { reviewer: linkOf().name, skipped: o.skipped || [] } : {})
  const errors = []
  const write = (what, fn) => {
    if (dry) return null
    try {
      return fn()
    } catch (e) {
      errors.push(`${what}: ${firstLine(e)}`)
      io.log(`review #${number}: ${what} failed: ${firstLine(e)}`)
      return null
    }
  }
  // A second opinion (review.shadow): the comment and the ledger line, nothing else.
  const shadow = Boolean(o.shadow)
  // A pull request people opened (review.people): the status by peopleDecision, the comment,
  // the level label and the ledger line; nothing is asked of an owner.
  const people = Boolean(o.people)
  const decide = people ? peopleDecision : reviewDecision
  const setStatus = (state, description, url) =>
    shadow ? null : write("commit status", () => gh.post(`statuses/${sha}`, { state, context: config.status_context, description: String(description).slice(0, 140), ...(url ? { target_url: url } : {}) }))
  const postComment = (body) => {
    if (dry) io.log(body)
    return write("comment", () => gh.post(`issues/${number}/comments`, { body }))?.html_url || ""
  }
  const ledger = (outcome, usage) =>
    write("ledger", () =>
      io.ledger.append({
        at: io.now().toISOString(),
        role: "reviewer",
        agent: linkOf().name,
        ...(shadow ? { shadow: true } : {}),
        issue: shadow || people ? null : o.issue || null,
        row: o.row,
        pr: number,
        sha,
        run,
        outcome,
        turns: usage?.turns ?? 0,
        usd: usage?.usd ?? 0,
        model: modelOf(usage),
        ...(usage?.unavailable ? { unavailable: usage.unavailable, ...(usage.resets_at ? { resets_at: usage.resets_at } : {}) } : {}),
      }),
    )

  // The review did not happen. Pending, never success: nothing merges on a review that did
  // not run. The mark carries no verdict, so this head still counts as not reviewed, and
  // `attempt` lets the tick stop after REVIEW_RETRIES retries. A run where the agent itself
  // was unavailable is not the PR's fault and is not counted.
  // On a pull request people opened the status is error, not pending: nothing would move it on.
  const fail = (reason, { level = null, usage = null, unavailable = "" } = {}) => {
    const attempt = o.failedBefore + (unavailable ? 0 : 1)
    const d = decide({ config, out: null, pathLevel: level, failure: reason })
    const body = reviewComment(d, null, { sha, failure: reason, unavailable, attempt, retries: people ? PEOPLE_RETRIES : REVIEW_RETRIES, model: modelOf(usage), turns: usage?.turns, usd: usage?.usd, run, runUrl, shadow, people, ...who() })
    io.log(`review #${number}: ${d.description}`)
    const comment = postComment(body)
    setStatus(d.state, d.description, comment)
    return { ok: !errors.length, pr: number, sha, outcome: "failed", state: d.state, description: d.description, reason, attempt, unavailable: unavailable || null, comment, body, errors }
  }

  // code: { baseSha, paths, byPath, have } as `prepare` measured them; out: the reviewer's
  // output (or one made up here when the reviewer was not asked); ran: the reviewer ran.
  const conclude = (code, { out, usage = null, ran }) => {
    const { byPath } = code
    // People's pull requests have no decision item, so an approval needs no options to stand.
    const v = people ? { out, downgraded: null } : validateReview(out, { pathLevel: byPath, config })
    if (v.downgraded) io.log(`review #${number}: not taken as an approval: ${v.downgraded}`)
    let d = decide({ config, out: v.out, pathLevel: byPath })
    let judged = v.out
    // models.strict (prepare put the expected models in the order): a review that is not
    // independent of the writer's model is no approval. A rejection stands; anything else waits
    // for an owner at SAME_AUTHOR_LEVEL at least, with no option that could apply by itself.
    // A head whose writer is not on record (writer "") is no more independent than one of the writer's model.
    const check = ran && o.models ? (o.models.writer ? modelCheck({ ...o.models, reported: usage?.models || [], aliases: config.models?.aliases, truncated: usage?.models_truncated === true }) : { held: "unknown", why: "unknown", model: "" }) : null
    // Every model reported is checked; the comment shows the first SHOWN_MODELS.
    const models = check && { ...o.models, reviewer: linkOf().name, reported: (usage?.models || []).slice(0, SHOWN_MODELS), held: check.held, why: check.held ? TEXT.models.why[check.why](check.model, o.models.expected) : "" }
    if (check?.held) {
      if (d.verdict === "approve") judged = { ...judged, verdict: "needs_human", ask: TEXT.models.ask(models.why) }
      d = { ...reviewDecision({ config, out: judged, pathLevel: d.level < SAME_AUTHOR_LEVEL ? SAME_AUTHOR_LEVEL : byPath }), pathLevel: d.pathLevel }
      io.log(`review #${number}: not an independent review (${models.why}): ${d.verdict}, level ${d.level}, for an owner`)
    }
    // review.independent with a chain: a stand-in that is the CLI that wrote the change did
    // the review. Its word is taken, but not for an unattended merge at the lowest levels:
    // the level is at least SAME_AUTHOR_LEVEL, so the merge follows the rule for that level
    // (with the defaults: an owner is asked, and it merges if nobody answers).
    // A pull request people opened was not written by the executor's CLI.
    const sameAuthor = !people && ran && config.review?.independent === true && Boolean(linkOf().cli) && linkOf().cli === (config.agents?.executor || "claude") ? linkOf().name : ""
    const raised = Boolean(sameAuthor) && d.level < SAME_AUTHOR_LEVEL
    if (raised) {
      // An approval at that level is put to an owner as a question; the reviewer wrote none.
      const asks = d.verdict === "approve" && !v.downgraded
      judged = asks ? { ...v.out, ask: TEXT.sameAuthorAsk(sameAuthor), options: [], recommend: null } : v.out
      d = { ...reviewDecision({ config, out: judged, pathLevel: SAME_AUTHOR_LEVEL }), pathLevel: d.pathLevel }
      io.log(`review #${number}: level raised to ${d.level}: ${sameAuthor} wrote the change and reviewed it`)
    }
    io.log(`review #${number}: ${d.verdict}, level ${d.level} (path ${d.pathLevel}, reviewer ${d.reviewerLevel}) -> ${d.state}: ${d.description}`)

    // comment, status, label, ledger
    const body = reviewComment(d, judged, {
      ...(raised ? { sameAuthor } : {}),
      ...(models ? { models } : {}),
      shadow,
      people,
      sha,
      base: config.base,
      baseSha: code.baseSha,
      mode: config.mode,
      approvedLabel: config.labels.approved,
      defaultHours: config.merge.default_after_hours,
      actsNow: config.merge.act_on_recommendation === true,
      paths: code.paths,
      downgraded: v.downgraded,
      model: modelOf(usage, ran),
      turns: usage?.turns,
      usd: usage?.usd,
      run,
      runUrl,
      ...(ran ? who() : {}),
    })
    const comment = postComment(body)
    setStatus(d.state, d.description, comment)
    const prefix = config.labels.level_prefix
    const label = `${prefix}${d.level}`
    const have = code.have
    // A person may have pushed again while this head was reviewed. Its status is this head's
    // alone; the level label is the pull request's, and is left to the review of the newer head.
    let moved = ""
    if (people && !dry) {
      try {
        const now = String(gh.get(`pulls/${number}`)?.head?.sha || "")
        if (now && now !== sha) moved = now
      } catch (e) {
        io.log(`review #${number}: the pull request was not read again (${firstLine(e)}), labelled as reviewed`)
      }
    }
    if (moved) io.log(`review #${number}: the head moved to ${short(moved)}, the level label is left to its review`)
    if (!shadow && !moved) write("label", () => {
      try {
        gh.get(`labels/${encodeURIComponent(label)}`)
      } catch {
        // Not there yet (or just created by a parallel run, which the next call survives).
        try {
          gh.post("labels", { name: label, color: LEVEL_COLORS[d.level], description: TEXT.label(d.level) })
        } catch {}
      }
      if (!have.includes(label)) gh.post(`issues/${number}/labels`, { labels: [label] })
      for (const old of have) if (old.startsWith(prefix) && old !== label) gh.del(`issues/${number}/labels/${encodeURIComponent(old)}`)
    })
    if (ran) ledger(d.verdict, usage)
    return {
      ok: !errors.length,
      pr: number,
      sha,
      outcome: "reviewed",
      verdict: d.verdict,
      level: d.level,
      state: d.state,
      waits: d.waits,
      description: d.description,
      downgraded: v.downgraded,
      comment,
      body,
      errors,
    }
  }
  return { errors, setStatus, ledger, fail, conclude }
}

// ---------- part one: prepare ----------

// opts: as for `run`.
// -> { go: true, order }: the reviewer is to run, then `publish`.
//    { go: false, result }: the run ended here; `result` is what `run` returns.
export function prepare(opts, io) {
  const config = io.config
  const gh = io.gh
  const number = Number(opts?.pr)
  if (!Number.isInteger(number) || number <= 0) throw new Error(`review: pr must be a PR number, got ${JSON.stringify(opts?.pr)}`)
  const dry = Boolean(opts?.dry)
  const stop = (result) => ({ go: false, result })
  const skip = (reason, extra = {}) => {
    io.log(`review #${number}: skipped, ${reason}`)
    return stop({ ok: true, pr: number, outcome: "skipped", reason, ...extra })
  }

  if (config.mode === "off") return skip(TEXT.skip.off)
  const pr = gh.get(`pulls/${number}`)
  const sha = String(pr.head?.sha || "")
  const ref = String(pr.head?.ref || "")
  if (pr.state !== "open") return skip(TEXT.skip.notOpen(pr.merged_at ? "merged" : pr.state))
  // Somebody else's pull request on a prefix of review.shadow: reviewed as a second opinion.
  // Any other with review.people: reviewed for its status (core/config.mjs reviewKind).
  const kind = reviewKind(ref, config)
  const shadowOn = kind === "shadow" ? shadowPrefix(ref, config) : ""
  const people = kind === "people"
  if (!kind) return skip(TEXT.skip.notOurs(ref, config.branch_prefix))
  // A fork can name its branch anything. Only branches of this repository are the pipeline's.
  const [headRepo, baseRepo] = [pr.head?.repo?.full_name, pr.base?.repo?.full_name]
  const same = (x, y) => String(x).toLowerCase() === String(y).toLowerCase()
  if (!headRepo || (baseRepo && !same(headRepo, baseRepo)) || (gh.repo && !same(headRepo, gh.repo))) return skip(TEXT.skip.fork(headRepo || "deleted"))
  if (pr.base?.ref !== config.base) return skip(TEXT.skip.base(pr.base?.ref, config.base))
  if (people && pr.draft) return skip(TEXT.skip.draft)

  // Only marks posted by the pipeline's own account count, when the io layer knows which
  // that is. When it does not, an earlier verdict on this head is believed only if the commit
  // status names its comment (marks.believedReviews): a comment anyone could have typed must
  // not be able to keep the real review from running. The tick reads it the same way.
  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  const comments = trustedComments(gh.list(`issues/${number}/comments?per_page=100`), authors)
  let believed = comments
  if (!authors) {
    let status = null
    try {
      status = (gh.get(`commits/${sha}/status?per_page=100`)?.statuses || []).find((s) => s.context === config.status_context) || null
    } catch {
      // not readable: no earlier verdict is believed, the review runs
    }
    believed = believedReviews(comments, { authors: null, status })
  }
  const opinions = shadowOn ? findMarks("shadow", comments) : []
  const done = shadowOn ? opinions.filter((m) => m.verdict && m.sha === sha).pop() || null : latestReview(believed)
  if (done && done.sha === sha && !opts?.force) return skip(TEXT.skip.reviewed(short(sha), done.verdict), { sha, verdict: done.verdict })

  const run = String(io.env.GITHUB_RUN_ID || "")
  const order = {
    v: 1,
    role: "review",
    cli: "",
    pr: number,
    sha,
    // A second opinion is checked against the issue its branch or its description names;
    // a pull request people opened against the one its description closes.
    issue: shadowOn ? issueOfBranch(ref, shadowOn) || Number(CLOSES.exec(String(pr.body || ""))?.[1]) || 0 : people ? Number(CLOSES.exec(String(pr.body || ""))?.[1]) || 0 : issueOfBranch(ref, config.branch_prefix),
    row: shadowOn || people ? 0 : rowOfBranch(ref, config.branch_prefix)?.row || 0,
    ...(shadowOn ? { shadow: true } : {}),
    ...(people ? { people: true } : {}),
    dry,
    run,
    runUrl: run && io.env.GITHUB_REPOSITORY ? `${io.env.GITHUB_SERVER_URL || "https://github.com"}/${io.env.GITHUB_REPOSITORY}/actions/runs/${run}` : "",
    failedBefore: findMarks(shadowOn ? "shadow" : "review", comments).filter((m) => m.failed === true && m.sha === sha && !m.unavailable).length,
    have: labelNames(pr),
  }
  const { issue, row } = order
  const x = writer(io, order)
  // A row of a spec drafted from a feature request (labels.feature): reviewed only while the
  // version its work started on holds; nothing is written otherwise (cli/roles/spec-gate.mjs).
  const bound = shadowOn || people ? null : specHold(io, { issue, row })
  if (bound?.hold) return skip(bound.hold, { sha })

  // The daily limit covers every agent run. If the ledger cannot be read the review goes
  // ahead: a review costs little, and a PR left without one costs a person's time.
  let entries = []
  try {
    entries = io.ledger.read()
  } catch (e) {
    io.log(`review #${number}: ledger not readable (${firstLine(e)}), the daily limit is not checked`)
  }
  // Which reviewer: the first of the chain that is not cooling down after it could not be used.
  // models.strict, on the pipeline's own pull requests only (a person's has no executor model):
  // one expected to run the writer's model reviews only when no other can now. The writer's model
  // is the one the executor was expected to run when it pushed this very head (its ledger line);
  // "" when that is not on record, and then what the review finds is put to an owner.
  const chain = reviewerChain(config)
  const writerModel = kind === "managed" && config.models?.strict === true ? writtenBy(entries, number, sha) : null
  const sameAsWriter = (l) => Boolean(writerModel) && modelId(l.model, config.models.aliases) === modelId(writerModel, config.models.aliases)
  const pick = writerModel === null ? pickReviewer(chain, entries, io.now()) : pickIndependent(chain, entries, io.now(), sameAsWriter)
  order.link = pick.link
  order.cli = pick.link.cli || ""
  order.last = pick.last
  order.skipped = pick.skipped
  if (pick.skipped.length) io.log(`review #${number}: ${pick.link.name} reviews; not usable now: ${pick.skipped.map((k) => `${k.name} (${k.reason}, until ${k.until})`).join(", ")}`)
  if (writerModel !== null) {
    order.models = { writer: writerModel, expected: pick.link.model }
    if (sameAsWriter(pick.link)) io.log(`review #${number}: ${pick.link.name} is expected to run the writer's model (${writerModel}); what it finds is put to an owner`)
    if (!writerModel) io.log(`review #${number}: who wrote ${short(sha)} is not on record; what the review finds is put to an owner`)
  }
  const b = budget(entries, { issue: -1, limits: config.limits, now: io.now() })
  if (!b.ok && shadowOn) return skip(TEXT.failure.budget(b.reason), { sha })
  if (!b.ok) return stop(x.fail(TEXT.failure.budget(b.reason), { unavailable: "budget" }))

  x.setStatus("pending", TEXT.status.reviewing)

  const dir = io.fs.mkdtemp("pipeline-review-")
  try {
    // ---- the code: base with the PR merged in, as GitHub merged it ----
    const git = io.makeGit({ cwd: dir })
    let changed = []
    let files = []
    let diffStat = ""
    let diffBytes = 0
    try {
      git.git(["init", "-q"])
      if (!fetchMerge(io, git, pr)) {
        const fresh = gh.get(`pulls/${number}`)
        if (fresh.head?.sha !== sha) return skip(TEXT.skip.moved(short(sha), short(fresh.head?.sha)), { sha })
        if (fresh.mergeable === false || fresh.mergeable_state === "dirty") {
          // A person resolves the conflict: said once on this head, and counted, so that the tick stops asking.
          if (people) return stop(x.fail(TEXT.failure.conflict(config.base)))
          // No verdict and no mark: the head is not reviewed, and reworking the conflict is the tick's call.
          const description = TEXT.status.conflict(config.base)
          io.log(`review #${number}: ${description}`)
          x.setStatus("pending", description)
          return stop({ ok: !x.errors.length, pr: number, sha, outcome: "conflict", state: "pending", description, errors: x.errors })
        }
        return stop(x.fail(TEXT.failure.noMergeRef))
      }
      // Nothing is checked out here: the commits are read as git holds them.
      order.mergeSha = git.git(["rev-parse", MERGE_REF]).trim()
      order.baseSha = git.git(["rev-parse", `${MERGE_REF}^1`]).trim()
      // --no-renames: a rename shows as the old path deleted and the new one added, and both count for the path rules.
      // The status of each file is kept for the rules that hold only for added files (risk.levelN with when: added).
      changed = nameStatus(git.git(["diff", "--no-color", "--no-renames", "--name-status", "-z", `${MERGE_REF}^1`, MERGE_REF]))
      files = changed.map((c) => c.path)
      diffStat = git.git(["diff", "--no-color", "--stat=200", `${MERGE_REF}^1`, MERGE_REF]).trimEnd()
      diffBytes = git.git(["diff", "--no-color", `${MERGE_REF}^1`, MERGE_REF]).length
    } catch (e) {
      return stop(x.fail(TEXT.failure.checkout(firstLine(e))))
    }
    // A rule that looks at what a file's diff touches (risk.levelN with diff_matches) gets that diff.
    const diffOf = (path) => {
      try {
        return git.git(["diff", "--no-color", "--no-renames", `${MERGE_REF}^1`, MERGE_REF, "--", `:(literal)${path}`])
      } catch {
        return null
      }
    }
    const judged = withPatches(config.risk, changed, diffOf)
    order.paths = classifyPaths(config.risk, judged)
    order.byPath = pathLevel(config.risk, judged)
    io.log(`review #${number}: head ${short(sha)} on ${config.base} ${short(order.baseSha)}, ${files.length} files, ${diffBytes} bytes of diff, level ${order.byPath} by path`)

    // ---- nothing for a reviewer to read: the verdict is made here ----
    const S = TEXT.synthetic
    if (!files.length) return stop(x.conclude(order, { out: { verdict: "needs_human", level: 0, problems: [], followups: [], ask: S.emptyAsk, summary: S.empty }, ran: false }))
    if (diffBytes > MAX_DIFF_BYTES)
      return stop(x.conclude(order, { out: { verdict: "needs_human", level: 0, problems: [], followups: [], ask: S.bigAsk, summary: S.big(files.length, diffBytes, MAX_DIFF_BYTES) }, ran: false }))

    // ---- the prompt. What the PR is checked against: the row of a spec issue, or the issue of a single task.
    let issueObj = null
    let spec = null
    let specRow = null
    if (issue) {
      try {
        issueObj = bound?.issue || gh.get(`issues/${issue}`)
        const parsed = row ? parseSpec(issueObj.body) : null
        specRow = parsed?.isSpec ? parsed.rows.find((r) => r.n === row) || null : null
        spec = specRow ? parsed : null
      } catch (e) {
        io.log(`review #${number}: issue #${issue} not readable (${firstLine(e)}), reviewing without it`)
      }
    }
    // The comments of the issue the executor was given (cli/roles/thread.mjs). No executor wrote a
    // pull request people opened: that one is checked against the issue's title and body, as before.
    const given = kind === "managed" && issueObj ? commentsGiven(io, { issue, pr: number, prComments: comments, entries, authors }) : { comments: [], lost: 0 }
    // ---- the screenshots of this head (stack.preview), or the ones its description shows ----
    // The folder they go in must not be a path of the change itself (a file, or a link that
    // would point the writes elsewhere): then the reviewer goes without them.
    if (String(config.stack?.preview || "").trim()) {
      try {
        // by name in any case: a self-hosted runner may have a file system that ignores it
        const top = git.git(["ls-tree", "-z", MERGE_REF]).split("\0").map((e) => e.split("\t").slice(1).join("\t").toLowerCase())
        if (top.includes(PREVIEW_DIR.toLowerCase())) throw new Error(`the change has a path ${PREVIEW_DIR}`)
        const at = previewBranch(config)
        order.previews = loadShots(gh, at, previewFolder(number, sha))
        const shown = new RegExp(`/pr-${number}/([0-9a-f]{12})/`).exec(String(pr.body || ""))?.[1]
        if (!order.previews.length && shown) order.previews = loadShots(gh, at, previewFolder(number, shown))
        if (order.previews.length) io.log(`review #${number}: ${order.previews.length} screenshot(s)`)
      } catch (e) {
        io.log(`review #${number}: the screenshots were not read (${firstLine(e)}), reviewing without them`)
        order.previews = []
      }
    }
    order.prompt = buildReviewPrompt({
      template: io.fs.read(`${io.home}/prompts/reviewer.md`),
      config,
      pr: { number, title: pr.title, body: pr.body, labels: labelNames(pr) },
      issue: issueObj ? { number: issue, title: issueObj.title, body: issueObj.body } : null,
      comments: given.comments,
      commentsLost: given.lost,
      spec,
      row: specRow,
      diffStat,
      previews: (order.previews || []).map((p) => p.name),
      nonce: io.nonce(),
      people,
    })
    return { go: true, order }
  } finally {
    // The directory holds a copy of the repository; mkdtemp made it, nothing else is in it.
    if (String(dir).includes("pipeline-review-")) io.proc.run("rm", ["-rf", dir])
  }
}

// ---------- part two: the agent ----------

// order: what `prepare` wrote. -> the result for `publish`: { rc, output, usage }, or
// { error: "checkout" | "crashed", reason } when the reviewer never ran.
// The merge commit is fetched by its id, so this is the very code `prepare` measured.
export async function agent(order, io) {
  const config = io.config
  const link = order.link || reviewerChain(config)[0]
  const refused = io.machineProblem ? io.machineProblem(link.cli || "claude", link.command || "") : ""
  if (refused) {
    io.log(`refused: ${refused}`)
    return { v: 1, order: orderId(order), rc: null, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "runner" } }
  }
  const dir = io.fs.mkdtemp("pipeline-review-")
  try {
    const git = io.makeGit({ cwd: dir })
    try {
      if (!/^[0-9a-f]{40,64}$/.test(String(order.mergeSha || ""))) throw new Error("the order names no merge commit")
      git.git(["init", "-q"])
      git.remote(["fetch", "-q", "--no-tags", `--depth=${FETCH_DEPTH}`, git.url, `+${order.mergeSha}:${MERGE_REF}`])
      git.git(["checkout", "-q", "--detach", MERGE_REF])
    } catch (e) {
      return { v: 1, order: orderId(order), error: "checkout", reason: firstLine(e) }
    }
    // The screenshots go next to the code, where the prompt says they are (prepare made sure
    // the change has nothing at that path). Without them the review goes on.
    try {
      for (const p of cleanPreviews(order.previews)) io.fs.write(`${dir}/${PREVIEW_DIR}/${p.name}`, Buffer.from(p.b64, "base64"))
    } catch (e) {
      io.log(`the screenshots were not written: ${firstLine(e)}`)
    }
    let res
    try {
      res = await io.agent({
        ...(link.command ? { command: link.command, name: link.name } : { cli: link.cli }),
        tag: "reviewer",
        prompt: order.prompt,
        cwd: dir,
        model: link.model,
        minutes: config.limits.reviewer_minutes,
        schema: io.fs.read(`${io.home}/prompts/reviewer.schema.json`),
        tools: "readonly",
        maxTurns: MAX_TURNS,
      })
    } catch (e) {
      return { v: 1, order: orderId(order), error: "crashed", reason: firstLine(e) }
    }
    let output = res?.output && typeof res.output === "object" && !Array.isArray(res.output) ? res.output : null
    // hooks.review_extra: the repository's own rules on top of the reviewer's answer. It can
    // raise the level and add problems, nothing else (cli/core/hooks.mjs).
    const extra = String(config.hooks?.review_extra || "").trim()
    if (output && extra && io.hook) {
      let h
      try {
        h = io.hook("review_extra", extra, { hook: "review_extra", pr: order.pr, issue: order.issue || null, base_sha: order.baseSha, merge_sha: order.mergeSha, review: { verdict: output.verdict, level: output.level, problems: output.problems || [], summary: output.summary || "" } }, { cwd: dir })
      } catch (e) {
        h = { error: `the review_extra hook could not be started: ${firstLine(e)}` }
      }
      if (h.error) {
        io.log(h.error)
        return { v: 1, order: orderId(order), error: "hook", reason: h.error, usage: res?.usage || null }
      }
      const applied = applyReviewExtra(output, h.answer)
      output = applied.out
      io.log(`review_extra: ${applied.notes.join(", ") || "nothing added"}`)
    }
    return { v: 1, order: orderId(order), rc: Number.isInteger(res?.rc) ? res.rc : null, output, usage: res?.usage || null }
  } finally {
    if (String(dir).includes("pipeline-review-")) io.proc.run("rm", ["-rf", dir])
  }
}

// ---------- part three: publish ----------

// order: the one `prepare` wrote (the caller has made sure of that: handoff.openOrder);
// result: what the agent part left, as text or parsed, or null when it left nothing.
// -> what `run` returns.
export function publish(order, result, io) {
  const config = io.config
  const x = writer(io, order)
  const level = order.byPath
  // A reviewer with another one behind it in the chain: whatever kept it from answering
  // (its job left nothing, it crashed, timed out, gave no answer), it "could not be used".
  // That is not counted against the pull request, the reviewer cools down, and the next
  // round asks the one behind it.
  const handsOver = order.last === false
  const cleaned = cleanResult(result)
  const r = cleaned && cleaned.order === orderId(order) ? cleaned : null
  // A row of a drafted spec: the version its work started on has to hold still, whatever the
  // reviewer left. Changed, no longer approved or not readable while the reviewer ran: no review
  // comment, no failure counted, no level label and nothing approved; the status says why, and
  // the ledger has the run when it cost something (or the outage, for the cooldown).
  const bound = order.shadow || order.people ? null : specHold(io, { issue: order.issue, row: order.row })
  if (bound?.hold) {
    io.log(`review #${order.pr}: not posted, ${bound.hold}`)
    x.setStatus("pending", bound.hold)
    const spent = r?.usage
    if (spent?.unavailable) x.ledger("unavailable", spent)
    else if (spent && (spent.turns > 0 || spent.usd > 0)) x.ledger("stale", spent)
    return { ok: !x.errors.length, pr: order.pr, sha: order.sha, outcome: "skipped", reason: bound.hold, errors: x.errors }
  }
  if (!r && !handsOver) return x.fail(TEXT.failure.noResult, { level })
  if (r?.error === "checkout") return x.fail(TEXT.failure.checkout(plain(r.reason)))
  // The reviewer answered and the repository's hook failed: not the reviewer's doing, so no
  // hand-over. The review did not happen; it is tried again like any failed review.
  if (r?.error === "hook") {
    const res = x.fail(TEXT.failure.hook(plain(r.reason)), { level, usage: r.usage })
    x.ledger("failed", r.usage)
    return { ...res, ok: !x.errors.length, errors: x.errors }
  }
  if (r?.error && !handsOver) return x.fail(TEXT.failure.crashed(plain(r.reason)), { level })
  const usage = r?.usage || { turns: 0, usd: 0, models: [] }
  let failure = ""
  if (!r) failure = TEXT.failure.noResult
  else if (r.error) failure = TEXT.failure.crashed(plain(r.reason))
  else if (usage.unavailable) failure = TEXT.failure.unavailable(usage.unavailable)
  else if (!r.output) failure = [124, 137].includes(Number(r.rc)) ? TEXT.failure.timeout(config.limits.reviewer_minutes) : TEXT.failure.noOutput(r.rc ?? "?")
  if (failure) {
    const unavailable = usage.unavailable || (handsOver ? "failed" : "")
    if (handsOver) failure = TEXT.failure.handsOver(order.link?.name || "", failure)
    const res = x.fail(failure, { level, usage, unavailable })
    x.ledger(unavailable ? "unavailable" : "failed", unavailable ? { ...usage, unavailable } : usage)
    return { ...res, ok: !x.errors.length, errors: x.errors }
  }
  // A result with a non-zero exit (say, the turn limit hit after the answer) is still a result.
  return x.conclude(order, { out: r.output, usage, ran: true })
}

// ---------- run ----------

// opts: { pr: number, dry: no writes to GitHub or the ledger (the reviewer still runs),
//         force: review again a head that already has a verdict }
// -> { ok, pr, sha, outcome: "skipped" | "conflict" | "reviewed" | "failed", ... }
//    skipped:  { reason }
//    conflict: { state: "pending", description }
//    reviewed: { verdict, level, state, waits, description, downgraded, comment, body }
//    failed:   { state: "pending", description, reason, attempt, unavailable, comment, body }
// `ok` is false only when something could not be written to GitHub (`errors` lists what).
// The three parts in one process, handing over what the three jobs hand over, as JSON text.
export async function run(opts, io) {
  const first = prepare(opts, io)
  if (!first.go) return first.result
  const order = JSON.parse(JSON.stringify(first.order))
  return publish(order, JSON.stringify(await agent(order, io)), io)
}
