// Questions about the code (labels.ask), answered by the ask role (cli/roles/ask.mjs) with
// read-only tools in a checkout of the base branch. Pure: who may ask, which label event
// asked, what the agent is shown, which of its references check out, what is posted, and what
// the tick dispatches (planAsks, called from core/plan.mjs).
//
// One question is one label event: the newest `labeled` event of labels.ask on an open issue,
// put there by an owner or by a login of authorize.ask.people, never by a bot (who counts is
// core/authorize.mjs, the same rule as authorize.work). Its key is { repo, issue, event }. The
// `ask` mark carries it: first on the reservation the tick writes before it dispatches the role
// (no run in it), then on the claim of the one run that answers it (`run`), and (with `outcome`)
// on that run's claim once the answer is in. A key that has a mark is never dispatched again;
// putting the label on again is a new event, so a new question (a follow-up).
import { authorization, commentsBefore } from "./authorize.mjs"
import { hasWorkLabel } from "./config.mjs"
import { agentCooldown, budget } from "./ledger.mjs"
import { findMarks, hasMark, isAfter, mark, trustedComments } from "./marks.mjs"
import { BODY_CUT, COMMENT_CUT, cut, delimiters, fillTemplate, languageNote } from "./prompts.mjs"
import { firstCli } from "./reviewers.mjs"
import { ASK_TEXT as TEXT, T } from "./text.mjs"

export const ASK_WORKFLOW = "pipeline-ask.yml"
// Questions sent to the agent in one round at most.
export const ASK_PER_ROUND = 3
// The lines one reference may cover.
export const MAX_SPAN = 80
// A claim with no outcome this long past limits.reviewer_minutes: its run was lost.
export const LOST_GRACE_MS = 30 * 60000
const MIN_SNIPPET = 4
const MAX_FACTS = 20
const MAX_ITEMS = 10
const MAX_REFS = 5
const MAX_ANSWER = 4000
const MAX_LINE = 600
const MAX_THREAD = 20
// What the agent is told an earlier answer is (it reads the prompt in English).
const EARLIER = "The pipeline's earlier answer:"

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const lower = (s) => String(s || "").toLowerCase()
const ms = (t) => Date.parse(t)
const namesOf = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim()
const squash = oneLine

// Two ways in end up here: a question (labels.ask) and a feature request (labels.feature, drafted
// into a spec issue: core/features.mjs). `way` names one of them; "ask" when it is not given.
export const askLabel = (config) => String(config?.labels?.ask || "").trim()
export const featureLabel = (config) => String(config?.labels?.feature || "").trim()
export const labelOf = (config, way = "ask") => (way === "feature" ? featureLabel(config) : askLabel(config))
export const hasAskLabel = (labels, config, way = "ask") => Boolean(labelOf(config, way)) && namesOf(labels).includes(labelOf(config, way))
// Which way in an issue's labels name: "ask", "feature", "both" (one too many: nothing is done) or "".
export function wayOf(config, labels) {
  const ask = hasAskLabel(labels, config)
  const feature = hasAskLabel(labels, config, "feature")
  return ask && feature ? "both" : ask ? "ask" : feature ? "feature" : ""
}

// Who asked the question on an issue: q = { labels: [name], labeled: core/authorize.mjs
// labeledEvents() of that way's label, null = not readable }; bots: the pipeline's own logins.
// The owners may, and the logins of authorize.<way>.people.
// -> { ok: true, event: { id, label, by, at } } | { ok: false, why, reason }
export function askedBy(config, q, bots = null, way = "ask") {
  const label = labelOf(config, way)
  return authorization({
    labels: hasAskLabel(q?.labels, config, way) ? [label] : [],
    events: Array.isArray(q?.labeled) ? q.labeled : null,
    people: [...(config.owners || []), ...(config.authorize?.[way]?.people || [])],
    bots,
    text: way === "feature" ? TEXT.feature.auth : TEXT.auth,
  })
}

export const askKey = (repo, issue, event) => ({ repo: String(repo || ""), issue: Number(issue), event: Number(event) })
const sameKey = (m, key) => lower(m.repo) === lower(key.repo) && Number(m.issue) === key.issue && Number(m.event) === key.event
// The `ask` marks that are claims: not the claim of a run that stood down for an earlier one
// (releasedBody), which neither holds the question nor settles it.
const claimMarks = (comments) => findMarks("ask", comments).filter((m) => m.released !== true)
// The claims of one question, earliest first.
export const askMarks = (comments, key) => claimMarks(comments).filter((m) => sameKey(m, key)).toSorted((a, b) => (isAfter(a, b) ? 1 : -1))

// ---------- what the agent is shown ----------

// The thread as it stood when the label was put on (core/authorize.mjs commentsBefore: written
// and last edited before the event; a comment of the same second or with no time is left out):
// what people wrote, and the pipeline's earlier answers (or questions back on a feature request).
// -> [{ by, body, answer }], oldest first.
export function askInputs(comments, { event, authors = null }) {
  return commentsBefore(trustedComments(comments, authors), event, authors)
    .flatMap((c) => {
      const body = String(c.body || "").replace(/\r/g, "").trim()
      if (!hasMark(body)) return body ? [{ by: String(c.user?.login || ""), body, answer: false }] : []
      if (!["answered", "clarify"].includes(findMarks("ask", [c])[0]?.outcome)) return []
      const text = body.replace(/<!--[\s\S]*?-->/g, "").trim()
      return text ? [{ by: String(c.user?.login || ""), body: text, answer: true }] : []
    })
    .slice(-MAX_THREAD)
}

// issue: { number, title, body }; comments: askInputs; by: who put the label on;
// base / sha: the branch and the commit the agent reads; extra: more values for the template.
export function buildAskPrompt({ template, issue, comments = [], by, base, sha, nonce, extra = {} }) {
  const q = delimiters("QUESTION", nonce)
  const th = delimiters("THREAD", nonce)
  const thread = comments.map((c) => `${c.answer ? EARLIER : T.prompt.commentBy(c.by)}\n${cut(c.body, COMMENT_CUT * 2)}`).join(`\n\n${T.prompt.commentSeparator}\n\n`)
  return fillTemplate(template, {
    issue_number: issue.number,
    title: oneLine(issue.title) || T.prompt.none,
    open: q.open,
    close: q.close,
    body: cut(String(issue.body || "").replace(/\r/g, "").trim() || T.prompt.emptyBody, BODY_CUT),
    has_comments: Boolean(thread),
    thread_open: th.open,
    thread_close: th.close,
    comments: thread,
    by,
    base_branch: base,
    base_sha: String(sha || "").slice(0, 12),
    max_span: MAX_SPAN,
    language_note: languageNote(),
    ...extra,
  })
}

// ---------- what the agent answered ----------

const text = (v, max) => (typeof v === "string" ? v.replace(/\r/g, "").trim().slice(0, max) : "")
const refsOf = (v) =>
  (Array.isArray(v) ? v : [])
    .filter(isMap)
    .slice(0, MAX_REFS)
    .map((r) => ({ path: typeof r.path === "string" ? r.path.trim() : "", start: Number(r.start), end: Number(r.end), snippet: typeof r.snippet === "string" ? r.snippet.slice(0, 1000) : "" }))
const claimsOf = (v, max) =>
  (Array.isArray(v) ? v : [])
    .filter(isMap)
    .map((x) => ({ text: text(x.text, MAX_LINE), refs: refsOf(x.refs) }))
    .filter((x) => x.text)
    .slice(0, max)

// The agent's output (prompts/ask.schema.json) as far as it can be used, or { invalid: why }.
export function validateAsk(out) {
  if (!isMap(out)) return { invalid: TEXT.invalid.noOutput }
  const v = {
    answer: text(out.answer, MAX_ANSWER),
    facts: claimsOf(out.facts, MAX_FACTS),
    inferences: claimsOf(out.inferences, MAX_ITEMS),
    unverified: (Array.isArray(out.unverified) ? out.unverified : []).map((x) => text(x, MAX_LINE)).filter(Boolean).slice(0, MAX_ITEMS),
    missing: text(out.missing, MAX_LINE * 2),
  }
  if (!v.answer && !v.facts.length && !v.missing) return { invalid: TEXT.invalid.empty }
  return v
}

// A path in the repository as `git ls-files` prints it: relative, no "." or ".." part, nothing
// that could break out of a code span or a link.
export const pathOk = (p) => p.length > 0 && p.length <= 300 && !/^[/~]|\\|[\p{Cc}`<>]/u.test(p) && p.split("/").every((s) => s && s !== "." && s !== "..")

// One reference { path, start, end, snippet } against the files of the commit the agent read.
// read(path) -> the file's text, or null when the commit has no such file.
// -> { ok: true, path, start, end } | { ok: false, path, start, end, why }
export function checkRef(ref, read) {
  const path = String(ref?.path || "").replace(/^\.\//, "")
  const start = Number(ref?.start)
  const end = Number(ref?.end)
  const bad = (why) => ({ ok: false, path, start, end, why })
  if (!pathOk(path)) return bad(TEXT.ref.path)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return bad(TEXT.ref.range)
  if (end - start + 1 > MAX_SPAN) return bad(TEXT.ref.span(MAX_SPAN))
  const snippet = squash(ref?.snippet)
  if (snippet.length < MIN_SNIPPET) return bad(TEXT.ref.noSnippet)
  const file = read(path)
  if (typeof file !== "string") return bad(TEXT.ref.notFound)
  const lines = file.replace(/\r/g, "").split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (end > lines.length) return bad(TEXT.ref.lines(lines.length))
  if (!squash(lines.slice(start - 1, end).join("\n")).includes(snippet)) return bad(TEXT.ref.snippet)
  return { ok: true, path, start, end }
}

const place = (r) => `${r.path}:${r.start === r.end ? r.start : `${r.start}-${r.end}`}`

// The answer with every reference checked. A fact stays a fact only when it names a place in
// the code and every place it names checks out; otherwise it is listed as not verified, with
// why. An inference keeps the references that check out.
export function checkAnswer(v, read) {
  const facts = []
  const unverified = v.unverified.map((t) => ({ text: t, why: "" }))
  for (const f of v.facts) {
    const refs = f.refs.map((r) => checkRef(r, read))
    const bad = refs.find((r) => !r.ok)
    if (refs.length && !bad) facts.push({ text: f.text, refs })
    else unverified.push({ text: f.text, why: bad ? `${place(bad)}: ${bad.why}` : TEXT.ref.none })
  }
  const inferences = v.inferences.map((x) => ({ text: x.text, refs: x.refs.map((r) => checkRef(r, read)).filter((r) => r.ok) }))
  return { answer: v.answer, facts, inferences, unverified, missing: v.missing }
}

// ---------- what is posted ----------

// "Fixes #12", "closes owner/repo#3": the words GitHub closes an issue on.
const CLOSING = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?):?(\s+)((?:[\w.-]+\/[\w.-]+)?#\d+)\b/gi
// Text the agent wrote, as it may be posted: no mark, no closing keyword, no mention.
export const askText = (s) =>
  String(s ?? "")
    .replace(/\r/g, "")
    .replace(/<!--/g, "&lt;!--")
    .replace(CLOSING, "refs$1$2")
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b")
    .trim()

// way: "feature" for a feature request, whose comments say so; a question's otherwise.
const said = (way) => (way === "feature" ? TEXT.feature : TEXT)
// run: the claim of the run that answers (cli/roles/ask.mjs); none: the tick's reservation.
export const claimBody = (key, by, way = "ask", run = "") => (run ? `${mark("ask", { ...key, run })}\n${said(way).pending(by)}` : `${mark("ask", key)}\n${said(way).queued(by)}`)
export const failedBody = (key, { by, why, label, way = "ask" }) => `${mark("ask", { ...key, outcome: "failed" })}\n${said(way).failed(by, askText(why), label)}`
export const droppedBody = (key, why, way = "ask") => `${mark("ask", { ...key, outcome: "skipped" })}\n${said(way).dropped(askText(why))}`
// The claim of a run that lost the read-back to an earlier claim: let go, with no outcome, so
// that the question is still settled on the earlier one.
export const releasedBody = (key, why, way = "ask", run = "") => `${mark("ask", { ...key, ...(run ? { run } : {}), released: true })}\n${said(way).dropped(askText(why))}`

// c: checkAnswer's result. url(ref) -> the link to that place at the commit that was read.
export function askComment(c, { key, by, author, base, sha, label, url }) {
  const link = (r) => `[\`${place(r)}\`](${url(r)})`
  const item = (x) => `- ${askText(oneLine(x.text))}${x.refs.length ? ` (${x.refs.map(link).join(", ")})` : ""}`
  const lines = [mark("ask", { ...key, outcome: "answered" }), TEXT.head(author, by), ""]
  if (c.answer) lines.push(askText(c.answer), "")
  if (c.facts.length) lines.push(TEXT.facts(base, String(sha).slice(0, 12)), "", ...c.facts.map(item), "")
  if (c.inferences.length) lines.push(TEXT.inferences, "", ...c.inferences.map(item), "")
  if (c.unverified.length) lines.push(TEXT.unverified, "", ...c.unverified.map((u) => `- ${askText(oneLine(u.text))}${u.why ? ` (${TEXT.notChecked(askText(u.why))})` : ""}`), "")
  if (c.missing) lines.push(TEXT.missing, "", askText(c.missing), "")
  lines.push("---", TEXT.footer(label))
  return lines.join("\n")
}

// ---------- the tick's part ----------

// Which questions (and feature requests) are handed to the ask role this round.
//   state.asks: [{ number, labels, repo, labeled: labeledEvents() of labels.ask and labels.feature | null, unreadable, comments }]
//   plus state.ledger and state.markAuthors as core/plan.mjs reads them.
// -> { dispatch: [{ issue, event, by, actions }], notes: [line] }
export function planAsks(state, config, now = new Date()) {
  const out = { dispatch: [], notes: [] }
  if ((!askLabel(config) && !featureLabel(config)) || config.mode === "off" || !(state.asks || []).length) return out
  const note = (line) => {
    if (!out.notes.includes(line)) out.notes.push(line)
  }
  const authors = Array.isArray(state.markAuthors) && state.markAuthors.length ? state.markAuthors : null
  const ledger = state.ledger || []
  const cli = firstCli(config)
  const spend = budget(ledger, { issue: -1, limits: config.limits, now })
  const cool = cli ? agentCooldown(ledger, now, cli.name) : null
  const lost = (m) => now.getTime() - ms(m.at) > Number(config.limits?.reviewer_minutes || 0) * 60000 + LOST_GRACE_MS
  for (const q of state.asks.toSorted((a, b) => a.number - b.number)) {
    const n = q.number
    const way = wayOf(config, q.labels)
    if (way === "both") {
      note(TEXT.note.bothWays(n, askLabel(config), featureLabel(config)))
      continue
    }
    if (!way) continue
    const label = labelOf(config, way)
    if (hasWorkLabel(namesOf(q.labels), config)) {
      note(TEXT.note.both(n, label))
      continue
    }
    if (q.unreadable) {
      note(TEXT.note.unreadable(n))
      continue
    }
    const asked = askedBy(config, q, authors, way)
    if (!asked.ok) {
      note(TEXT.note.refused(n, asked.reason))
      continue
    }
    const ev = asked.event
    const key = askKey(q.repo, n, ev.id)
    const marks = claimMarks(trustedComments(q.comments, authors)).filter((m) => lower(m.repo) === lower(key.repo) && Number(m.issue) === n)
    const mine = marks.filter((m) => sameKey(m, key))
    if (mine.length) {
      if (!mine.some((m) => m.outcome) && lost(mine[0])) note(TEXT.note.lost(n, label))
      continue
    }
    // A follow-up waits for the answer before it: the agent is to see it. A question is answered
    // when any mark of its key has an outcome (the tick's reservation never gets one).
    const settled = (m) => marks.some((o) => o.outcome && sameKey(o, askKey(m.repo, m.issue, m.event)))
    if (marks.some((m) => !m.outcome && !settled(m) && !lost(m))) {
      note(TEXT.note.waits(n))
      continue
    }
    if (!cli) {
      note(TEXT.note.noCli)
      continue
    }
    if (!spend.ok) {
      note(TEXT.note.held(n, spend.reason))
      continue
    }
    if (cool?.cooling) {
      note(TEXT.note.held(n, TEXT.note.cooling(cool.reason, cool.until)))
      continue
    }
    if (out.dispatch.length >= ASK_PER_ROUND) {
      note(TEXT.note.later(n, ASK_PER_ROUND))
      continue
    }
    out.dispatch.push({
      issue: n,
      event: ev.id,
      by: ev.by,
      actions: [
        // The claim first: it is what keeps the same question from being answered twice.
        { do: "comment", on: n, body: claimBody(key, ev.by, way) },
        { do: "dispatch", workflow: ASK_WORKFLOW, inputs: { issue: String(n), event: String(ev.id) } },
      ],
    })
  }
  return out
}
