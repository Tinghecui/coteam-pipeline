// Feature requests (labels.feature). The ask role (cli/roles/ask.mjs) reads the request with
// read-only tools, like a question, and either asks one question back on the request (what it
// is for, a decision only an owner can take, how to tell it is done) or hands back a draft. The
// pipeline writes the spec issue from that draft itself (docs/spec-format.md), checks it, and
// opens it as an issue of its own, linked to the request both ways and without the work label:
// it is not worked on until an owner puts that label on it.
// Pure: what the agent's draft has to hold, how the spec issue is written from it, the check it
// has to pass, and how a drafted spec is known and found again.
//
// One request and one label event draft at most one spec: the spec issue carries a `spec` mark
// with { repo, origin, event } in its body, and before one is opened the issues opened since the
// label event are looked through for it (findSpec). A drafted spec is known by that mark in the
// body of an issue the pipeline's own account opened (isGeneratedSpec).
import { askedBy, askText, pathOk, wayOf } from "./asks.mjs"
import { mark, parseMark } from "./marks.mjs"
import { checkSpec, parseSpec } from "./spec.mjs"
import { ASK_TEXT, T } from "./text.mjs"

export { wayOf }

const MAX_LINE = 600
const MAX_ITEMS = 20
const MAX_ROWS = 20
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const lower = (s) => String(s || "").toLowerCase()
const str = (v, max) => (typeof v === "string" ? v.replace(/\r/g, "").trim().slice(0, max) : "")
const strs = (v, max = MAX_LINE, n = MAX_ITEMS) =>
  (Array.isArray(v) ? v : [])
    .map((x) => str(x, max))
    .filter(Boolean)
    .slice(0, n)

// Who asked for the draft: the owners and the logins of authorize.feature.people (asks.mjs askedBy).
export const featureBy = (config, q, bots = null) => askedBy(config, q, bots, "feature")

// ---------- the agent's draft (prompts/feature.schema.json) ----------

// -> { clarify: text } (one question back on the request) | { draft } | { invalid: why }
export function validateFeature(out) {
  const F = ASK_TEXT.feature
  const I = F.invalid
  if (!isMap(out)) return { invalid: I.noOutput }
  const missing = (Array.isArray(out.missing) ? out.missing : []).filter((m) => typeof m === "string" && Object.hasOwn(F.missing, m))
  const question = str(out.question, MAX_LINE * 2)
  const open = strs(out.open)
  if (question || missing.length || open.length)
    return { clarify: [question || (missing.length ? F.missingAsk(missing.map((m) => F.missing[m])) : ""), ...open.map((o) => `- ${o}`)].filter(Boolean).join("\n\n") }
  const d = {
    title: str(out.title, 200),
    summary: str(out.summary, 8000),
    requirement: str(out.requirement, 4000),
    criteria: strs(out.criteria, MAX_LINE, MAX_ITEMS * 2),
    decisions: (Array.isArray(out.decisions) ? out.decisions : [])
      .filter(isMap)
      .map((x) => ({ text: str(x.text, MAX_LINE), source: str(x.source, 300) }))
      .filter((x) => x.text)
      .slice(0, MAX_ITEMS),
    outOfScope: strs(out.out_of_scope),
    current: strs(out.current),
    risks: strs(out.risks),
    rows: (Array.isArray(out.rows) ? out.rows : [])
      .filter(isMap)
      .slice(0, MAX_ROWS)
      .map((r) => ({
        what: str(r.what, 300),
        where: (Array.isArray(r.where) ? r.where : []).map((p) => (typeof p === "string" ? p.trim().replace(/^\.\//, "") : "")).filter(Boolean).slice(0, 10),
        depends: (Array.isArray(r.depends) ? r.depends : []).map(Number),
        verify: str(r.verify, MAX_LINE),
      })),
  }
  const bad = (why) => ({ invalid: why })
  if (!d.title) return bad(I.title)
  if (!d.summary) return bad(I.summary)
  if (!d.requirement) return bad(I.requirement)
  if (!d.criteria.length) return bad(I.criteria)
  for (const [i, x] of d.decisions.entries()) if (!x.source) return bad(I.decisionSource(i + 1))
  if (!d.rows.length) return bad(I.rows)
  for (const [i, r] of d.rows.entries()) {
    const n = i + 1
    if (!r.what) return bad(I.rowWhat(n))
    if (!r.where.length) return bad(I.rowPath(n))
    const wrong = r.where.find((p) => !pathOk(p))
    if (wrong !== undefined) return bad(I.badPath(n, wrong))
    if (!r.verify) return bad(I.rowVerify(n))
    if (r.depends.some((x) => !Number.isInteger(x) || x < 1)) return bad(I.rowDeps(n))
  }
  return { draft: d }
}

// ---------- the spec issue, as the pipeline writes it ----------

export const specMark = (key) => mark("spec", { repo: String(key.repo || ""), origin: Number(key.origin), event: Number(key.event) })

// d: validateFeature's draft; key: { repo, origin: the request, event: its label event };
// by: who asked for it; work: the label that approves it. -> { title, body }
// Every text of the agent's goes through askText (no mark, no closing keyword, no mention); the
// sections, the table and the "nothing" are the language pack's.
export function renderSpec(d, { key, by, work }) {
  const H = T.spec.headings
  const F = ASK_TEXT.feature
  const none = T.spec.nothing[0]
  const line = (s) => askText(s).replace(/\s+/g, " ").trim()
  const cell = (s) => line(s).replace(/\|/g, "\\|")
  const numbered = (items) => (items.length ? items.map((x, i) => `${i + 1}. ${line(x)}`).join("\n") : none)
  const section = (name, text) => [`## ${name}`, "", text, ""]
  const row = (r, i) => `| ${i + 1} | ${cell(r.what)} | ${r.where.map((p) => `\`${p}\``).join(", ")} | ${r.depends.length ? r.depends.join(", ") : none} | ${cell(r.verify)} |`
  const body = [
    specMark(key),
    F.intro(key.origin, by, work),
    "",
    ...section(H.summary, askText(d.summary)),
    ...section(H.requirement, askText(d.requirement)),
    ...section(H.criteria, numbered(d.criteria)),
    ...section(H.decisions, d.decisions.length ? d.decisions.map((x, i) => `${i + 1}. ${line(F.source(x.text, x.source))}`).join("\n") : none),
    ...section(H.open, none),
    ...section(H.outOfScope, numbered(d.outOfScope)),
    ...section(H.current, numbered(d.current)),
    ...section(H.split, [`| ${F.header.join(" | ")} |`, `| ${F.header.map(() => "---").join(" | ")} |`, ...d.rows.map(row)].join("\n")),
    ...section(H.risks, numbered(d.risks)),
  ].join("\n")
  return { title: line(d.title).slice(0, 200), body }
}

// The check a drafted spec has to pass before it is opened: everything `spec check` asks
// (core/spec.mjs checkSpec), and every row names a path in backticks and how to verify it.
export function checkFeature(body, opts = {}) {
  const P = T.spec.problems
  const problems = checkSpec(body, opts)
  for (const r of parseSpec(body).rows) {
    if (![...String(r.where).matchAll(/`([^`]+)`/g)].length) problems.push(P.rowNoPath(r.n))
    if (!String(r.verify).trim()) problems.push(P.rowNoVerify(r.n))
  }
  return problems
}

// ---------- drafted specs ----------

// An issue the pipeline drafted: opened by its own account (any author when that is not known)
// and carrying the `spec` mark.
export function isGeneratedSpec(issue, authors = null) {
  if (!issue || issue.pull_request || !parseMark("spec", issue.body)) return false
  const own = Array.isArray(authors) && authors.length ? authors.map(lower) : null
  return !own || own.includes(lower(issue.user?.login))
}

// The spec drafted for key { repo, origin, event } among `issues` (REST issues), or null.
export function findSpec(issues, key, authors = null) {
  const same = (m) => m && lower(m.repo) === lower(key.repo) && Number(m.origin) === Number(key.origin) && Number(m.event) === Number(key.event)
  return (
    (issues || [])
      .filter((i) => isGeneratedSpec(i, authors) && same(parseMark("spec", i.body)))
      .toSorted((a, b) => a.number - b.number)[0] || null
  )
}

// ---------- what is posted on the request ----------

export const clarifyBody = (key, { by, question, label }) => `${mark("ask", { ...key, outcome: "clarify" })}\n${ASK_TEXT.feature.clarify(by, askText(question), label)}`
export const draftedBody = (key, { by, spec, work }) => `${mark("ask", { ...key, outcome: "drafted", spec: Number(spec) })}\n${ASK_TEXT.feature.drafted(by, spec, work)}`
