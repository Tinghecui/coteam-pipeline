// The ask role: answer a question about the code (labels.ask) from a read-only checkout of
// the base branch, once per label event (core/asks.mjs).
//
// Three parts, each a job of its own, like the reviewer (cli/core/handoff.mjs):
//   prepare  check the label event (the newest one, put on by an owner or a login of
//            ask.allow), take the tick's claim (or claim and read back) -> the base commit
//            -> prompt. Holds the bot's credential; starts no agent and runs no code.
//   agent    fetch that commit into a directory of its own and run the agent there with
//            read-only tools: no project setup, no tests, no hooks, no credential that can
//            write to GitHub.
//   publish  is the question still the one that was asked, and not answered meanwhile? ->
//            check every reference against that commit -> the claim comment becomes the
//            answer -> ledger line.
// `run` does the three in one process (the tests, a person's machine).
//
// It opens no branch and no pull request, dispatches nothing and never counts as an executor run.
import { askComment, askEvent, askInputs, askKey, askLabel, askMarks, buildAskPrompt, checkAnswer, claimBody, droppedBody, failedBody, hasAskLabel, mayAsk, validateAsk } from "../core/asks.mjs"
import { hasWorkLabel } from "../core/config.mjs"
import { cleanResult, digest, orderId } from "../core/handoff.mjs"
import { budget } from "../core/ledger.mjs"
import { markAuthors, trustedComments } from "../core/marks.mjs"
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
const questionDigest = (issue) => digest(`${issue?.title || ""}\n${issue?.body || ""}`)

// May this login ask? An owner (config.owners, or when that is empty an admin or maintainer),
// or a login of ask.allow.
function allowed(io, login) {
  const config = io.config
  const bots = markAuthors(io.botLogin, io.env?.PIPELINE_BOT) || []
  const allow = config.ask?.allow || []
  if ((config.owners || []).length) return mayAsk(login, { owners: config.owners, allow, bots })
  if (mayAsk(login, { allow, bots })) return true
  try {
    const p = io.gh.get(`collaborators/${encodeURIComponent(login)}/permission`)
    return ["admin", "maintain"].includes(String(p?.role_name || p?.permission || "")) && mayAsk(login, { owners: [login], bots })
  } catch {
    return false
  }
}

// Everything that writes. o: the order. The claim comment is where every outcome is said.
function writer(io, o) {
  const errors = []
  const key = askKey(o.repo, o.issue, o.event)
  const label = askLabel(io.config)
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
    settle(failedBody(key, { by: o.by, why, label }))
    if (usage) ledger(usage.unavailable ? "unavailable" : "failed", usage)
    return end("failed", why)
  }
  // The answer came too late for the question: said on the claim, the run still in the ledger.
  const drop = (why, usage) => {
    io.log(`ask #${o.issue}: not posted, ${why}`)
    settle(droppedBody(key, why))
    ledger("skipped", usage)
    return end("skipped", why)
  }
  return { key, label, errors, write, settle, ledger, end, fail, drop }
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
  const label = askLabel(config)
  if (!label) return skip(TEXT.skip.disabled)

  // ---- the question: open, labelled, the newest label event, by someone who may ask ----
  const issue = gh.get(`issues/${n}`)
  if (!issue || issue.pull_request) return skip(TEXT.skip.notIssue(n))
  if (issue.state !== "open") return skip(TEXT.skip.closed(n))
  if (!hasAskLabel(issue.labels, config)) return skip(TEXT.skip.noLabel(n, label))
  if (hasWorkLabel(names(issue.labels), config)) return skip(TEXT.skip.both(n, label))
  const ev = askEvent(gh.list(`issues/${n}/events?per_page=100`), label)
  if (!ev) return skip(TEXT.skip.noEvent(n, label))
  if (ev.id !== eventId) return skip(TEXT.skip.notLatest(eventId, ev.id))
  if (!allowed(io, ev.by)) return skip(TEXT.skip.notAllowed(ev.by))
  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  const key = askKey(gh.repo || io.env?.GITHUB_REPOSITORY, n, ev.id)
  const read = () => gh.list(`issues/${n}/comments?per_page=100`)
  let all = read()
  let mine = askMarks(trustedComments(all, authors), key)
  if (mine.some((m) => m.outcome)) return skip(TEXT.skip.done)

  const order = {
    v: 1,
    role: "ask",
    cli: firstCli(config)?.cli || "",
    repo: key.repo,
    issue: n,
    event: ev.id,
    by: ev.by,
    at: ev.at,
    author: String(issue.user?.login || ""),
    digest: questionDigest(issue),
    base: config.base,
    sha: "",
    claim: 0,
    dry,
    run: String(io.env?.GITHUB_RUN_ID || ""),
  }
  // ---- the claim: the tick's, or (started by hand) one of our own, read back: the earliest wins ----
  if (!mine.length && !dry) {
    const posted = gh.post(`issues/${n}/comments`, { body: claimBody(key, ev.by) })
    all = read()
    mine = askMarks(trustedComments(all, authors), key)
    if (mine[0] && String(mine[0].id) !== String(posted?.id)) {
      order.claim = Number(posted?.id) || 0
      writer(io, order).settle(droppedBody(key, TEXT.skip.claimed))
      return skip(TEXT.skip.claimed)
    }
  }
  order.claim = Number(mine[0]?.id) || 0
  const x = writer(io, order)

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
    template: io.fs.read(`${io.home}/prompts/ask.md`),
    issue: { number: n, title: issue.title, body: issue.body },
    comments: askInputs(all, { at: ev.at, authors }),
    by: ev.by,
    base: config.base,
    sha: order.sha,
    nonce: io.nonce(),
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
    const res = await io.agent({
      cli,
      tag: "ask",
      prompt: order.prompt,
      cwd: dir,
      model: firstCli(io.config)?.model || "",
      minutes: io.config.limits.reviewer_minutes,
      schema: io.fs.read(`${io.home}/prompts/ask.schema.json`),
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
  if (!r || r.order !== orderId(order)) return x.fail(TEXT.failure.noResult)
  if (r.error === "checkout") return x.fail(TEXT.failure.checkout(plain(r.reason)))
  if (r.error) return x.fail(TEXT.failure.crashed(plain(r.reason)))
  const usage = r.usage
  if (usage.unavailable) return x.fail(TEXT.failure.unavailable(usage.unavailable), usage)

  // ---- answered meanwhile (the same question run twice)? Then this answer is not posted ----
  const gh = io.gh
  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  let mine
  try {
    mine = askMarks(trustedComments(gh.list(`issues/${order.issue}/comments?per_page=100`), authors), x.key)
  } catch (e) {
    // Nothing is written over a claim that another run may have answered meanwhile.
    io.log(`ask #${order.issue}: the comments could not be read again (${firstLine(e)}); nothing is posted`)
    x.ledger("failed", usage)
    return { ...x.end("failed", firstLine(e)), ok: false }
  }
  if (mine.some((m) => m.outcome)) {
    io.log(`ask #${order.issue}: answered already; this answer is not posted`)
    x.ledger("skipped", usage)
    return x.end("skipped", TEXT.skip.done)
  }

  // ---- still the question that was asked: open, labelled by the same event, not edited ----
  let stale = ""
  try {
    const issue = gh.get(`issues/${order.issue}`)
    const ev = askEvent(gh.list(`issues/${order.issue}/events?per_page=100`), x.label)
    if (issue?.state !== "open") stale = TEXT.stale.closed
    else if (!hasAskLabel(issue.labels, io.config)) stale = TEXT.stale.label(x.label)
    else if (ev?.id !== order.event) stale = TEXT.stale.again
    else if (questionDigest(issue) !== order.digest) stale = TEXT.stale.edited(x.label)
  } catch (e) {
    stale = TEXT.stale.unreadable(firstLine(e))
  }
  if (stale) return x.drop(stale, usage)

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

// ---------- run ----------

// opts: { issue, event, dry } -> { ok, issue, event, outcome: "skipped" | "failed" | "answered", ... }
export async function run(opts, io) {
  const first = prepare(opts, io)
  if (!first.go) return first.result
  const order = JSON.parse(JSON.stringify(first.order))
  return publish(order, JSON.stringify(await agent(order, io)), io)
}

// ---------- for the tick ----------

// The open issues that carry labels.ask, with what core/asks.mjs planAsks reads of them.
// Nothing when labels.ask is not set. Reads only.
export async function gatherAsks(io, problems = []) {
  const { gh, config } = io
  const label = askLabel(config)
  if (!label) return []
  let list
  try {
    list = await gh.list(`issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`)
  } catch (e) {
    problems.push(`${label}: ${firstLine(e)}`)
    return []
  }
  const out = []
  for (const i of list.filter((x) => !x.pull_request)) {
    const q = { number: i.number, title: i.title || "", labels: names(i.labels), repo: gh.repo || io.env?.GITHUB_REPOSITORY || "", labeled: null, unreadable: false, comments: [] }
    try {
      q.labeled = askEvent(await gh.list(`issues/${i.number}/events?per_page=100`), label)
      q.comments = (await gh.list(`issues/${i.number}/comments?per_page=100`)).map((c) => ({ id: c.id, body: c.body || "", created_at: c.created_at, updated_at: c.updated_at || c.created_at, user: { login: c.user?.login || "" } }))
    } catch {
      q.unreadable = true
    }
    out.push(q)
  }
  return out
}
