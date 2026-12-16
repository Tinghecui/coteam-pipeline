// The ask role: answer a question about the code (labels.ask) from a read-only checkout of
// the base branch, once per label event (core/asks.mjs).
//
// Three parts, each a job of its own, like the reviewer (cli/core/handoff.mjs):
//   prepare  check the label event (the newest one, put on by an owner or a login of
//            authorize.ask.people: core/authorize.mjs), take the tick's claim (or claim and
//            read back) -> the base commit -> prompt. Holds the bot's credential; starts no
//            agent and runs no code.
//   agent    fetch that commit into a directory of its own and run the agent there with
//            read-only tools: no project setup, no tests, no hooks, no credential that can
//            write to GitHub.
//   publish  is the question still the one that was asked, and not answered meanwhile? ->
//            check every reference against that commit -> the claim comment becomes the
//            answer -> ledger line.
// `run` does the three in one process (the tests, a person's machine).
//
// It opens no branch and no pull request, dispatches nothing and never counts as an executor run.
//
// A feature request (labels.feature) goes the same way, with its own prompt and output
// (core/features.mjs): publish posts one question back on the request, or writes the spec issue
// from the agent's draft, checks it and opens it (without the work label), once per label event,
// and the claim becomes the link to it.
import { askComment, askedBy, askInputs, askKey, askLabel, askMarks, buildAskPrompt, checkAnswer, claimBody, droppedBody, failedBody, featureLabel, labelOf, releasedBody, validateAsk, wayOf } from "../core/asks.mjs"
import { issueDigest, labeledEvents } from "../core/authorize.mjs"
import { hasWorkLabel } from "../core/config.mjs"
import { checkFeature, clarifyBody, draftedBody, findSpec, renderSpec, validateFeature } from "../core/features.mjs"
import { cleanResult, orderId } from "../core/handoff.mjs"
import { budget } from "../core/ledger.mjs"
import { markAuthors, trustedComments } from "../core/marks.mjs"
import { forbiddenHits } from "../core/policy.mjs"
import { firstCli } from "../core/reviewers.mjs"
import { ASK_TEXT as TEXT } from "../core/text.mjs"

export const MAX_TURNS = 40
// History the agent can look into with git log / git blame.
const FETCH_DEPTH = 200
const REF = "refs/pipeline/ask"

const firstLine = (e) => String(e?.message || e).split("\n")[0].slice(0, 300)
const names = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)
// Text from the agent's job that ends up in a comment: one line, and not able to write a mark.
const plain = (s) => String(s || "").replace(/\s+/g, " ").replace(/<!--/g, "&lt;!--").trim().slice(0, 300)
// A branch name in a URL path: each part encoded, the slashes kept.
const refPath = (name) => String(name).split("/").map(encodeURIComponent).join("/")

// Who asked the question on this issue now (core/asks.mjs askedBy), by the label of `way`.
// Events that cannot be read count as no one.
function whoAsked(io, issue, way = "ask") {
  let labeled = null
  try {
    labeled = labeledEvents(io.gh.list(`issues/${issue.number}/events?per_page=100`), [labelOf(io.config, way)])
  } catch {
    // not readable: authorization() says so
  }
  return askedBy(io.config, { labels: issue.labels, labeled }, markAuthors(io.botLogin, io.env?.PIPELINE_BOT), way)
}

// Is `issue` (as GitHub has it now) a question, or a feature request, that may be answered: open,
// one way in and no work label, the newest label event of that way's label put on by someone who
// may ask. prepare and publish both ask this; publish also gives the way it was asked, the label
// event and the text it was asked with, and the issue has to be the same question still.
// -> { ok: true, way, event: { id, by, at } } | { ok: false, why, reason?, latest? }
function entry(io, issue, { way = "", event = 0, digest = "" } = {}) {
  const no = (why, more = {}) => ({ ok: false, why, ...more })
  if (!issue || issue.pull_request) return no("not_issue")
  if (issue.state !== "open") return no("closed")
  const now = wayOf(io.config, issue.labels)
  if (now === "both") return no("both_ways")
  if (!now || (way && now !== way)) return no("no_label")
  if (hasWorkLabel(names(issue.labels), io.config)) return no("work")
  const asked = whoAsked(io, { number: issue.number, labels: issue.labels }, now)
  if (!asked.ok) return no("refused", { reason: asked.reason })
  if (event && Number(asked.event.id) !== event) return no("not_latest", { latest: Number(asked.event.id) })
  if (digest && issueDigest(issue) !== digest) return no("edited")
  return { ok: true, way: now, event: { ...asked.event, id: Number(asked.event.id) } }
}

// The spec already drafted for this order's request and label event (core/features.mjs
// findSpec), among the issues opened or changed since the label event: { spec } | { error }.
function specOf(io, o) {
  try {
    const list = io.gh.list(`issues?state=all&since=${encodeURIComponent(o.at)}&per_page=100`)
    return { spec: findSpec(list, { repo: o.repo, origin: o.issue, event: o.event }, markAuthors(io.botLogin, io.env?.PIPELINE_BOT)) }
  } catch (e) {
    return { error: firstLine(e) }
  }
}

// Everything that writes. o: the order. The claim comment is where every outcome is said.
function writer(io, o) {
  const errors = []
  // The outcome stays the claim's: it names the run that answered.
  const key = { ...askKey(o.repo, o.issue, o.event), run: o.run || "local" }
  const way = o.kind === "feature" ? "feature" : "ask"
  const label = labelOf(io.config, way)
  const write = (what, fn) => {
    if (o.dry) return null
    try {
      return fn()
    } catch (e) {
      errors.push(`${what}: ${firstLine(e)}`)
      io.log(`ask #${o.issue}: ${what} failed: ${firstLine(e)}`)
      return null
    }
  }
  const settle = (body) => {
    if (o.dry) io.log(body)
    return write("comment", () => (o.claim ? io.gh.patch(`issues/comments/${o.claim}`, { body }) : io.gh.post(`issues/${o.issue}/comments`, { body })))
  }
  const ledger = (outcome, usage) =>
    write("ledger", () =>
      io.ledger.append({
        at: io.now().toISOString(),
        role: "ask",
        agent: o.cli,
        issue: o.issue,
        row: null,
        pr: null,
        run: o.run,
        outcome,
        turns: usage?.turns ?? 0,
        usd: usage?.usd ?? 0,
        model: usage?.models?.[0] || firstCli(io.config)?.model || "",
        ...(usage?.unavailable ? { unavailable: usage.unavailable, ...(usage.resets_at ? { resets_at: usage.resets_at } : {}) } : {}),
      }),
    )
  const end = (outcome, reason, extra = {}) => ({ ok: !errors.length, issue: o.issue, event: o.event, outcome, reason, errors, ...extra })
  const fail = (why, usage = null) => {
    io.log(`ask #${o.issue}: ${why}`)
    settle(failedBody(key, { by: o.by, why, label, way }))
    if (usage) ledger(usage.unavailable ? "unavailable" : "failed", usage)
    return end("failed", why)
  }
  // The answer came too late for the question: said on the claim, the run still in the ledger as
  // `stale`, a run that counts (`skipped` is for a run that did not start the agent).
  const drop = (why, usage) => {
    io.log(`ask #${o.issue}: not posted, ${why}`)
    settle(droppedBody(key, why, way))
    ledger("stale", usage)
    return end("skipped", why)
  }
  // A feature request: the claim becomes the link to the spec drafted from it.
  const linked = (spec) => {
    io.log(`ask #${o.issue}: the spec is #${spec}`)
    settle(draftedBody(key, { by: o.by, spec, work: io.config.labels.work }))
    return end("drafted", "", { spec })
  }
  return { key, label, errors, write, settle, ledger, end, fail, drop, linked }
}

// ---------- part one: prepare ----------

// opts: { issue, event, dry } -> { go: true, order } | { go: false, result }
export function prepare(opts, io) {
  const config = io.config
  const gh = io.gh
  const n = Number(opts?.issue)
  const eventId = Number(opts?.event)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`ask: issue must be an issue number, got ${JSON.stringify(opts?.issue)}`)
  if (!Number.isInteger(eventId) || eventId <= 0) throw new Error(`ask: event must be a label event id, got ${JSON.stringify(opts?.event)}`)
  const dry = Boolean(opts?.dry)
  const skip = (reason) => {
    io.log(`ask #${n}: skipped, ${reason}`)
    return { go: false, result: { ok: true, issue: n, event: eventId, outcome: "skipped", reason } }
  }
  if (config.mode === "off") return skip(TEXT.skip.off)
  if (!askLabel(config) && !featureLabel(config)) return skip(TEXT.skip.disabled)

  // ---- the question: open, labelled, the newest label event, by someone who may ask ----
  // (a feature request: the same, by the feature label)
  const issue = gh.get(`issues/${n}`)
  const e = entry(io, issue, { event: eventId })
  if (!e.ok) {
    const S = TEXT.skip
    const label = labelOf(config, wayOf(config, issue?.labels))
    return skip({ not_issue: S.notIssue(n), closed: S.closed(n), both_ways: S.bothWays(n, askLabel(config), featureLabel(config)), no_label: S.noLabel(n, askLabel(config) || featureLabel(config)), work: S.both(n, label), refused: e.reason, not_latest: S.notLatest(eventId, e.latest) }[e.why])
  }
  const { way, event: ev } = e
  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  const key = askKey(gh.repo || io.env?.GITHUB_REPOSITORY, n, ev.id)
  const read = () => gh.list(`issues/${n}/comments?per_page=100`)
  let all = read()
  const mine = askMarks(trustedComments(all, authors), key)
  if (mine.some((m) => m.outcome)) return skip(TEXT.skip.done)
  // One run per label event: a run's claim (it names the run) holds it, unless it is this very
  // workflow run's (run again, it goes on with its own claim; a run by hand is "local", never the same).
  const runId = String(io.env?.GITHUB_RUN_ID || "")
  const held = mine.find((m) => m.run)
  if (held && !(runId && String(held.run) === runId)) return skip(TEXT.skip.claimed)

  const order = {
    v: 1,
    role: "ask",
    ...(way === "feature" ? { kind: "feature" } : {}),
    cli: firstCli(config)?.cli || "",
    repo: key.repo,
    issue: n,
    event: ev.id,
    by: ev.by,
    at: ev.at,
    author: String(issue.user?.login || ""),
    digest: issueDigest(issue),
    base: config.base,
    sha: "",
    claim: Number(held?.id) || 0,
    dry,
    run: runId,
  }
  // ---- the claim: this run's own, read back. The earliest run's claim wins; the tick's
  // reservation (no run in it) is nobody's, and only the run that wins takes it. ----
  if (!held && !dry) {
    const who = order.run || "local"
    const posted = gh.post(`issues/${n}/comments`, { body: claimBody(key, ev.by, way, who) })
    order.claim = Number(posted?.id) || 0
    all = read()
    const first = askMarks(trustedComments(all, authors), key).find((m) => m.run)
    if (first && String(first.id) !== String(posted?.id)) {
      writer(io, order).settle(releasedBody(key, TEXT.skip.claimed, way, who))
      return skip(TEXT.skip.claimed)
    }
  }
  const x = writer(io, order)

  // ---- a feature request whose spec is open already (a run that could not link it back): linked, no agent ----
  if (way === "feature") {
    const found = specOf(io, order)
    if (found.error) return { go: false, result: x.fail(TEXT.feature.findFailed(found.error)) }
    if (found.spec) return { go: false, result: x.linked(found.spec.number) }
  }

  // ---- the day's limits: an unreadable ledger starts nothing that costs money ----
  let entries
  try {
    entries = io.ledger.read()
  } catch (e) {
    return { go: false, result: x.fail(TEXT.failure.ledger(firstLine(e))) }
  }
  const b = budget(entries, { issue: -1, limits: config.limits, now: io.now() })
  if (!b.ok) return { go: false, result: x.fail(TEXT.failure.budget(b.reason)) }

  // ---- the commit the agent reads: the base branch as it is now ----
  try {
    order.sha = String(gh.get(`commits/${refPath(config.base)}`)?.sha || "")
  } catch (e) {
    return { go: false, result: x.fail(TEXT.failure.base(config.base, firstLine(e))) }
  }
  if (!/^[0-9a-f]{40,64}$/.test(order.sha)) return { go: false, result: x.fail(TEXT.failure.base(config.base, order.sha || "none")) }

  order.prompt = buildAskPrompt({
    template: io.fs.read(`${io.home}/prompts/${way === "feature" ? "feature" : "ask"}.md`),
    issue: { number: n, title: issue.title, body: issue.body },
    comments: askInputs(all, { event: ev, authors }),
    by: ev.by,
    base: config.base,
    sha: order.sha,
    nonce: io.nonce(),
    extra: way === "feature" ? { forbidden_paths: (config.risk?.forbidden || []).map((p) => `\`${p}\``).join(", ") } : {},
  })
  return { go: true, order }
}

// ---------- part two: the agent ----------

// The commit is fetched by its id, so this is the very code `prepare` chose.
export async function agent(order, io) {
  const cli = order.cli || firstCli(io.config)?.cli || "claude"
  const refused = io.machineProblem ? io.machineProblem(cli) : ""
  if (refused) {
    io.log(`refused: ${refused}`)
    return { v: 1, order: orderId(order), rc: null, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "runner" } }
  }
  const dir = io.fs.mkdtemp("pipeline-ask-")
  try {
    const git = io.makeGit({ cwd: dir })
    try {
      if (!/^[0-9a-f]{40,64}$/.test(String(order.sha || ""))) throw new Error("the order names no commit")
      git.git(["init", "-q"])
      git.remote(["fetch", "-q", "--no-tags", `--depth=${FETCH_DEPTH}`, git.url, `+${order.sha}:${REF}`])
      git.git(["checkout", "-q", "--detach", REF])
    } catch (e) {
      return { v: 1, order: orderId(order), error: "checkout", reason: firstLine(e) }
    }
    const kind = order.kind === "feature" ? "feature" : "ask"
    const res = await io.agent({
      cli,
      tag: kind,
      prompt: order.prompt,
      cwd: dir,
      model: firstCli(io.config)?.model || "",
      minutes: io.config.limits.reviewer_minutes,
      schema: io.fs.read(`${io.home}/prompts/${kind}.schema.json`),
      tools: "readonly",
      maxTurns: MAX_TURNS,
    })
    return { v: 1, order: orderId(order), rc: Number.isInteger(res?.rc) ? res.rc : null, output: res?.output && typeof res.output === "object" && !Array.isArray(res.output) ? res.output : null, usage: res?.usage || null }
  } catch (e) {
    return { v: 1, order: orderId(order), error: "crashed", reason: firstLine(e) }
  } finally {
    if (String(dir).includes("pipeline-ask-")) io.proc.run("rm", ["-rf", dir])
  }
}

// ---------- part three: publish ----------

// A file of the commit the agent read, as text; null when there is no such file there.
function fileAt(gh, path, sha) {
  try {
    const f = gh.get(`contents/${refPath(path)}?ref=${sha}`)
    if (!f || Array.isArray(f) || f.type !== "file" || typeof f.content !== "string") return null
    return Buffer.from(f.content, f.encoding === "base64" || !f.encoding ? "base64" : "utf8").toString("utf8")
  } catch {
    return null
  }
}

export function publish(order, result, io) {
  const x = writer(io, order)
  const r = cleanResult(result)
  const ran = r && r.order === orderId(order) && !r.error ? r.usage : null
  const gh = io.gh

  // ---- before anything is written, of success or failure: the claim is this run's, and the
  // question is not settled meanwhile. Otherwise nothing is written over it. ----
  if (!order.dry) {
    let mine
    try {
      mine = askMarks(trustedComments(gh.list(`issues/${order.issue}/comments?per_page=100`), markAuthors(io.botLogin, io.env?.PIPELINE_BOT)), x.key)
    } catch (e) {
      io.log(`ask #${order.issue}: the comments could not be read again (${firstLine(e)}); nothing is posted`)
      if (ran) x.ledger("failed", ran)
      return { ...x.end("failed", firstLine(e)), ok: false }
    }
    const own = mine.find((m) => String(m.id) === String(order.claim))
    const why = mine.some((m) => m.outcome) ? TEXT.skip.done : !own?.run || mine.find((m) => m.run) !== own ? TEXT.skip.claimed : ""
    if (why) {
      io.log(`ask #${order.issue}: ${why}; nothing is posted`)
      if (ran) x.ledger("stale", ran)
      return x.end("skipped", why)
    }
  }

  if (!r || r.order !== orderId(order)) return x.fail(TEXT.failure.noResult)
  if (r.error === "checkout") return x.fail(TEXT.failure.checkout(plain(r.reason)))
  if (r.error) return x.fail(TEXT.failure.crashed(plain(r.reason)))
  const usage = r.usage
  if (usage.unavailable) return x.fail(TEXT.failure.unavailable(usage.unavailable), usage)

  // ---- still the question that was asked, as prepare judges one: open, one way in, no work
  // label, asked by the same event that still counts, not edited ----
  const way = order.kind === "feature" ? "feature" : "ask"
  let stale = ""
  try {
    const e = entry(io, gh.get(`issues/${order.issue}`), { way, event: order.event, digest: order.digest })
    const S = TEXT.stale
    if (!e.ok) stale = { not_issue: S.closed, closed: S.closed, both_ways: S.bothWays(askLabel(io.config), featureLabel(io.config)), no_label: S.label(x.label), work: S.work, refused: e.reason, not_latest: S.again, edited: S.edited(x.label) }[e.why]
  } catch (e) {
    stale = TEXT.stale.unreadable(firstLine(e))
  }
  if (stale) return x.drop(stale, usage)
  if (way === "feature") return publishFeature(order, r, x, io)

  const v = validateAsk(r.output)
  if (v.invalid) return x.fail(r.output ? v.invalid : TEXT.failure.noOutput(r.rc ?? "?"), usage)
  // ---- every reference against the commit the agent read ----
  const files = new Map()
  const read = (path) => {
    if (!files.has(path)) files.set(path, fileAt(gh, path, order.sha))
    return files.get(path)
  }
  const checked = checkAnswer(v, read)
  const server = String(io.env?.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "")
  const url = (ref) => `${server}/${order.repo}/blob/${order.sha}/${refPath(ref.path)}#L${ref.start}${ref.end > ref.start ? `-L${ref.end}` : ""}`
  const body = askComment(checked, { key: x.key, by: order.by, author: order.author, base: order.base, sha: order.sha, label: x.label, url })
  x.settle(body)
  x.ledger("answered", usage)
  io.log(`ask #${order.issue}: answered, ${checked.facts.length} fact(s), ${checked.unverified.length} not verified`)
  return x.end("answered", "", { facts: checked.facts.length, unverified: checked.unverified.length, body })
}

// A feature request, answered and still the one that was asked: one question back on it, or the
// spec issue written from the draft, checked, opened once for this label event, and linked.
function publishFeature(order, r, x, io) {
  const F = TEXT.feature
  const usage = r.usage
  const v = validateFeature(r.output)
  if (v.invalid) return x.fail(r.output ? F.incomplete(v.invalid) : TEXT.failure.noOutput(r.rc ?? "?"), usage)
  if (v.clarify !== undefined) {
    x.settle(clarifyBody(x.key, { by: order.by, question: v.clarify, label: x.label }))
    x.ledger("clarify", usage)
    io.log(`ask #${order.issue}: one question asked back`)
    return x.end("clarify", "")
  }
  const { title, body } = renderSpec(v.draft, { key: { repo: order.repo, origin: order.issue, event: order.event }, by: order.by, work: io.config.labels.work })
  const problems = checkFeature(body, { isForbidden: (path) => forbiddenHits(io.config.risk, [{ path, status: "A" }]).length > 0 })
  if (problems.length) return x.fail(F.unchecked(problems), usage)
  if (order.dry) {
    io.log(body)
    return x.end("drafted", "")
  }
  // Opened already for this label event (a run that could not link it back, or the same run twice): that one.
  const found = specOf(io, order)
  if (found.error) return x.fail(F.findFailed(found.error), usage)
  let spec = found.spec
  if (!spec) {
    try {
      spec = io.gh.post("issues", { title, body })
    } catch (e) {
      return x.fail(F.createFailed(firstLine(e)), usage)
    }
    if (!Number.isInteger(spec?.number)) return x.fail(F.createFailed("no number came back"), usage)
    io.log(`ask #${order.issue}: opened the spec #${spec.number}`)
  }
  x.ledger("drafted", usage)
  return x.linked(spec.number)
}

// ---------- run ----------

// opts: { issue, event, dry } -> { ok, issue, event, outcome: "skipped" | "failed" | "answered" | "clarify" | "drafted", ... }
export async function run(opts, io) {
  const first = prepare(opts, io)
  if (!first.go) return first.result
  const order = JSON.parse(JSON.stringify(first.order))
  return publish(order, JSON.stringify(await agent(order, io)), io)
}

// ---------- for the tick ----------

// The open issues that carry labels.ask (or labels.feature), with what core/asks.mjs planAsks
// reads of them. Nothing when neither is set. Reads only.
export async function gatherAsks(io, problems = []) {
  const { gh, config } = io
  const labels = [askLabel(config), featureLabel(config)].filter(Boolean)
  if (!labels.length) return []
  const found = new Map()
  for (const label of labels) {
    try {
      for (const i of await gh.list(`issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`)) if (!i.pull_request) found.set(i.number, i)
    } catch (e) {
      problems.push(`${label}: ${firstLine(e)}`)
    }
  }
  const out = []
  for (const i of [...found.values()].toSorted((a, b) => a.number - b.number)) {
    const q = { number: i.number, title: i.title || "", labels: names(i.labels), repo: gh.repo || io.env?.GITHUB_REPOSITORY || "", labeled: null, unreadable: false, comments: [] }
    try {
      q.labeled = labeledEvents(await gh.list(`issues/${i.number}/events?per_page=100`), labels)
    } catch {
      // not readable: planAsks says who asked could not be read
    }
    try {
      q.comments =(await gh.list(`issues/${i.number}/comments?per_page=100`)).map((c) => ({ id: c.id, body: c.body || "", created_at: c.created_at, updated_at: c.updated_at || c.created_at, user: { login: c.user?.login || "" } }))
    } catch {
      q.unreadable = true
    }
    out.push(q)
  }
  return out
}
