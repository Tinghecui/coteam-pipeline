// The answerer role: read an owner's answer to a decision item that is not an option letter
// (answers.agent), and post on the item what it means (core/answers.mjs).
//
// Three parts, each a job of its own, like the reviewer (cli/core/handoff.mjs):
//   prepare  load the item and the comment, check that an owner wrote it and that it was not
//            read before -> prompt. Holds the bot's credential; starts no agent.
//   agent    the agent with read-only tools in an empty directory: no code, no credential
//            that can write to GitHub.
//   publish  validate the reading against the item's options -> for a new task, open a plain
//            issue -> one comment on the item with the `interpreted` mark -> ledger line.
// `run` does the three in one process (the tests, a person's machine).
//
// The tick applies a choice later, from the mark (core/plan.mjs); this role never merges,
// closes or dispatches anything.
import { interpretedComment, validateInterpretation } from "../core/answers.mjs"
import { cleanResult, orderId } from "../core/handoff.mjs"
import { parseAnswer, parseItem, TEXT as ITEM_TEXT } from "../core/items.mjs"
import { budget } from "../core/ledger.mjs"
import { findMarks, hasMark, markAuthors, trustedComments } from "../core/marks.mjs"
import { buildAnswerPrompt } from "../core/prompts.mjs"
import { firstCli } from "../core/reviewers.mjs"
import { ANSWERS_TEXT as TEXT } from "../core/text.mjs"

export const MAX_TURNS = 10
const firstLine = (e) => String(e?.message || e).split("\n")[0].slice(0, 300)
const lower = (s) => String(s || "").toLowerCase()

// Is this login an owner? config.owners, or (when that is empty) an admin or maintainer.
function isOwner(io, login) {
  const owners = (io.config.owners || []).map(lower)
  if (owners.length) return owners.includes(lower(login))
  try {
    const p = io.gh.get(`collaborators/${encodeURIComponent(login)}/permission`)
    return ["admin", "maintain"].includes(String(p?.role_name || p?.permission || ""))
  } catch {
    return false
  }
}

// Everything that writes. o: the order.
function writer(io, o) {
  const errors = []
  const write = (what, fn) => {
    if (o.dry) return null
    try {
      return fn()
    } catch (e) {
      errors.push(`${what}: ${firstLine(e)}`)
      io.log(`answer #${o.item}: ${what} failed: ${firstLine(e)}`)
      return null
    }
  }
  const post = (body) => {
    if (o.dry) io.log(body)
    return write("comment", () => io.gh.post(`issues/${o.item}/comments`, { body }))
  }
  const ledger = (outcome, usage) =>
    write("ledger", () =>
      io.ledger.append({
        at: io.now().toISOString(),
        role: "answerer",
        agent: o.cli,
        issue: o.item,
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
  const fail = (why, usage = null) => {
    io.log(`answer #${o.item}: ${why}`)
    post(interpretedComment({}, { comment: o.comment, by: o.by, why }))
    if (usage) ledger(usage.unavailable ? "unavailable" : "failed", usage)
    return { ok: !errors.length, item: o.item, comment: o.comment, outcome: "failed", reason: why, errors }
  }
  return { errors, write, post, ledger, fail }
}

// ---------- part one: prepare ----------

// opts: { item, comment, dry } -> { go: true, order } | { go: false, result }
export function prepare(opts, io) {
  const config = io.config
  const gh = io.gh
  const item = Number(opts?.item)
  const commentId = Number(opts?.comment)
  if (!Number.isInteger(item) || item <= 0) throw new Error(`answer: item must be an issue number, got ${JSON.stringify(opts?.item)}`)
  if (!Number.isInteger(commentId) || commentId <= 0) throw new Error(`answer: comment must be a comment id, got ${JSON.stringify(opts?.comment)}`)
  const skip = (reason) => {
    io.log(`answer #${item}: skipped, ${reason}`)
    return { go: false, result: { ok: true, item, comment: commentId, outcome: "skipped", reason } }
  }
  if (config.mode === "off") return skip(TEXT.skip.off)
  if (!config.answers?.agent) return skip(TEXT.skip.disabled)

  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  const issue = gh.get(`issues/${item}`)
  const labels = (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name))
  const meta = issue && issue.state === "open" && labels.includes(config.labels.decide) && (!authors || authors.map(lower).includes(lower(issue.user?.login))) ? parseItem(issue) : null
  if (!meta) return skip(TEXT.skip.noItem(item))
  const all = gh.list(`issues/${item}/comments?per_page=100`)
  const c = all.find((x) => Number(x.id) === commentId)
  if (!c || hasMark(c.body)) return skip(TEXT.skip.noComment(commentId))
  const by = String(c.user?.login || "")
  if (!isOwner(io, by)) return skip(TEXT.skip.notOwner(by))
  if (parseAnswer(c, meta)) return skip(TEXT.skip.letter)
  if (findMarks("interpreted", trustedComments(all, authors)).some((m) => Number(m.comment) === commentId)) return skip(TEXT.skip.done)

  const run = String(io.env.GITHUB_RUN_ID || "")
  const order = {
    v: 1,
    role: "answer",
    cli: firstCli(config)?.cli || "",
    item,
    comment: commentId,
    by,
    options: meta.options,
    dry: Boolean(opts?.dry),
    run,
  }
  // The daily limits cover every agent run.
  let entries = []
  try {
    entries = io.ledger.read()
  } catch (e) {
    io.log(`answer #${item}: ledger not readable (${firstLine(e)}), the daily limit is not checked`)
  }
  const b = budget(entries, { issue: -1, limits: config.limits, now: io.now() })
  if (!b.ok) return { go: false, result: writer(io, order).fail(TEXT.failure.budget(b.reason)) }
  order.prompt = buildAnswerPrompt({
    template: io.fs.read(`${io.home}/prompts/answerer.md`),
    item: { ...meta, body: issue.body },
    does: Object.fromEntries(Object.entries(ITEM_TEXT.does).map(([k, v]) => [k, typeof v === "function" ? v(false) : v])),
    answer: { by, body: c.body },
    nonce: io.nonce(),
  })
  return { go: true, order }
}

// ---------- part two: the agent ----------

export async function agent(order, io) {
  const cli = order.cli || firstCli(io.config)?.cli || "claude"
  const refused = io.machineProblem ? io.machineProblem(cli) : ""
  if (refused) {
    io.log(`refused: ${refused}`)
    return { v: 1, order: orderId(order), rc: null, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "runner" } }
  }
  // An empty directory: there is nothing to read but the prompt.
  const dir = io.fs.mkdtemp("pipeline-answer-")
  try {
    const res = await io.agent({
      cli,
      tag: "answerer",
      prompt: order.prompt,
      cwd: dir,
      model: firstCli(io.config)?.model || "",
      minutes: io.config.limits.reviewer_minutes,
      schema: io.fs.read(`${io.home}/prompts/answerer.schema.json`),
      tools: "readonly",
      maxTurns: MAX_TURNS,
    })
    return { v: 1, order: orderId(order), rc: Number.isInteger(res?.rc) ? res.rc : null, output: res?.output && typeof res.output === "object" && !Array.isArray(res.output) ? res.output : null, usage: res?.usage || null }
  } catch (e) {
    return { v: 1, order: orderId(order), error: "crashed", reason: firstLine(e) }
  } finally {
    if (String(dir).includes("pipeline-answer-")) io.proc.run("rm", ["-rf", dir])
  }
}

// ---------- part three: publish ----------

export function publish(order, result, io) {
  const x = writer(io, order)
  const r = cleanResult(result)
  if (!r || r.order !== orderId(order)) return x.fail(TEXT.failure.noResult)
  if (r.error) return x.fail(TEXT.failure.crashed(firstLine(r.reason)))
  const usage = r.usage
  if (usage.unavailable) return x.fail(TEXT.failure.unavailable(usage.unavailable), usage)
  // The tick may have said meanwhile that no reading came back: the owner was told to answer
  // with a letter, and a reading now must not be applied behind their back.
  try {
    const all = io.gh.list(`issues/${order.item}/comments?per_page=100`)
    if (findMarks("interpreted", trustedComments(all, markAuthors(io.botLogin, io.env?.PIPELINE_BOT))).some((m) => Number(m.comment) === Number(order.comment))) {
      io.log(`answer #${order.item}: comment ${order.comment} was given up on meanwhile; the reading is not posted`)
      x.ledger("skipped", usage)
      return { ok: true, item: order.item, comment: order.comment, outcome: "skipped", reason: TEXT.skip.done, errors: x.errors }
    }
  } catch (e) {
    io.log(`answer #${order.item}: the item's comments were not read again (${firstLine(e)})`)
  }
  const v = validateInterpretation(r.output, { options: order.options })
  if (v.invalid) return x.fail(r.output ? v.invalid : TEXT.failure.noOutput(r.rc ?? "?"), usage)
  let issue = 0
  if (v.action === "new_issue") {
    // A plain issue: without the work label nobody works on it until a person hands it over.
    issue = Number(x.write("issue", () => io.gh.post("issues", { title: v.title, body: `${v.body}\n\n${TEXT.issueFrom(order.item, order.by)}`.trim() }))?.number || 0)
    if (!issue && !order.dry) return x.fail(x.errors[x.errors.length - 1] || TEXT.invalid.noTitle, usage)
  }
  const body = interpretedComment(v, { comment: order.comment, by: order.by, issue, applyAfter: io.config.answers?.apply_after_minutes ?? 0 })
  x.post(body)
  x.ledger(v.action, usage)
  io.log(`answer #${order.item}: comment ${order.comment} read as ${v.action}${v.key ? ` ${v.key}` : ""}`)
  return { ok: !x.errors.length, item: order.item, comment: order.comment, outcome: v.action, key: v.key || null, issue: issue || null, body, errors: x.errors }
}

// ---------- run ----------

// opts: { item, comment, dry } -> { ok, item, comment, outcome: "skipped" | "failed" | "choose" | "new_issue" | "ask", ... }
export async function run(opts, io) {
  const first = prepare(opts, io)
  if (!first.go) return first.result
  const order = JSON.parse(JSON.stringify(first.order))
  return publish(order, JSON.stringify(await agent(order, io)), io)
}
