// A spec the pipeline drafted from a feature request (core/features.mjs), once an owner approves
// it by putting the work label on it. Pure: whether it is approved, which version the work goes
// by, and when the work on it stops.
//
// Approved: the newest `labeled` event of a work label on the spec, made by an owner (never
// authorize.work.people, never a bot). The first executor run that claims a row of it writes a
// `spec-lock` mark (lockBody): the digest of the title and body as they read then, the label
// event, and the issue and row it started with. Every later row, rework, review and merge goes
// by the earliest such mark; a later claim never writes another one over it.
//
// Once work has started, the spec is frozen when its title or body no longer has that digest,
// the approval is taken back (the label taken off, or put on again: a new event), it is closed,
// or it is gone. Then nothing more is dispatched, reworked, reviewed or merged for it; its open
// pull requests stay as they are. The tick says so once per version (a `spec-frozen` mark), and a
// frozen spec stays frozen: a change goes into a follow-up spec an owner approves anew. A spec
// that cannot be read only waits: it is looked at again next round.
// Before any work, a spec is not worked on while it has open questions or has lost its split
// table: a drafted spec is never a single task.
import { authorization, issueDigest } from "./authorize.mjs"
import { featureLabel } from "./asks.mjs"
import { workLabels } from "./config.mjs"
import { digest } from "./handoff.mjs"
import { findMarks, isAfter, mark, trustedComments } from "./marks.mjs"
import { parseSpec } from "./spec.mjs"
import { T } from "./text.mjs"

// The gate is on with labels.feature: drafted specs exist only then.
export const specGateOn = (config) => Boolean(featureLabel(config))

const namesOf = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)

// Who approved spec s ({ labels, labeled: labeledEvents() of the work labels | null }): an owner only.
export function specApproval(config, s, bots = null) {
  const A = T.approval
  const labels = workLabels(config).filter((l) => namesOf(s?.labels).includes(l))
  if (!labels.length) return { ok: false, why: "no_label", reason: A.noLabel(config.labels.work) }
  return authorization({ labels, events: Array.isArray(s?.labeled) ? s.labeled : null, people: config.owners || [], bots, text: A.auth })
}

// The `spec-lock` mark the first claim wrote, earliest first: { digest, event, by, issue, row } | null.
export function specLock(comments, authors = null) {
  const all = findMarks("spec-lock", trustedComments(comments, authors)).filter((m) => typeof m.digest === "string" && m.digest)
  return all.toSorted((a, b) => (isAfter(a, b) ? 1 : -1))[0] || null
}
export const lockBody = ({ digest: d, event, by, issue, row }) => `${mark("spec-lock", { digest: d, event: Number(event), by: String(by || ""), issue: Number(issue), row: Number(row) })}\n${T.approval.locked(by, row)}`

// s: the spec issue as it reads now: { number, state, title, body, labels, labeled, comments },
//    or { number, unreadable: true } / { number, missing: true }. A work issue has no state: open.
// -> { ok: true, approval, lock, digest }                   the work may go on (lock: null = not started)
//    { wait: true, why, text }                              not readable now: nothing this round
//    { refused: true, why, text }                           nothing started, and nothing may start
//    { frozen: true, why, text, version, lock, noted }      started, and the approved version no longer holds
export function specGate(config, s, authors = null) {
  const A = T.approval
  const n = s?.number
  if (s?.missing) return { frozen: true, why: "missing", text: A.frozen(n, A.why.missing), version: "missing", lock: null, noted: false }
  if (s?.unreadable) return { wait: true, why: "unreadable", text: A.unreadable(n) }
  const comments = trustedComments(s.comments, authors)
  const lock = specLock(comments)
  const approval = specApproval(config, s, authors)
  const current = issueDigest(s)
  const closed = Boolean(s.state) && s.state !== "open"
  if (!lock) {
    if (closed) return { refused: true, why: "closed", text: A.frozen(n, A.why.closed) }
    if (approval.why === "unreadable") return { wait: true, why: "unreadable", text: A.unreadable(n) }
    if (!approval.ok) return { refused: true, why: "unapproved", text: A.unapproved(n, approval.reason) }
    const spec = parseSpec(s.body)
    // Open questions first, split table or not: a drafted spec is never a single task.
    if (spec.open) return { refused: true, why: "open", text: A.open(n) }
    if (!spec.isSpec) return { refused: true, why: "no_split", text: A.noSplit(n) }
    return { ok: true, approval: approval.event, lock: null, digest: current }
  }
  let why = ""
  if (closed) why = "closed"
  else if (approval.why === "unreadable") return { wait: true, why: "unreadable", text: A.unreadable(n) }
  else if (!approval.ok) why = "revoked"
  else if (String(approval.event.id) !== String(lock.event)) why = "relabelled"
  else if (current !== lock.digest) why = "changed"
  const said = findMarks("spec-frozen", comments).filter((m) => m.lock === lock.digest)
  if (!why && !said.length) return { ok: true, approval: approval.event, lock, digest: current }
  // Said once already and nothing new since: frozen as it was said.
  if (!why) {
    const last = said[said.length - 1]
    return { frozen: true, why: String(last.why || ""), text: A.frozen(n, whyText(last.why, "")), version: String(last.version || ""), lock, noted: true }
  }
  const version = digest(JSON.stringify([why, current, approval.ok ? approval.event.id : approval.why])).slice(0, 16)
  return { frozen: true, why, text: A.frozen(n, whyText(why, approval.reason)), version, lock, noted: said.some((m) => m.version === version) }
}

const whyText = (why, reason) => {
  const W = T.approval.why
  return why === "revoked" ? W.revoked(reason || "") : typeof W[why] === "string" ? W[why] : W.changed
}

// The notice of a frozen spec, once per version (plan.mjs): on the spec, or on each of its open
// pull requests when the spec is gone.
export const frozenBody = (g, { merged, work }) => `${mark("spec-frozen", { lock: g.lock?.digest || "", version: g.version, why: g.why })}\n${T.approval.notice(g.text, merged, work)}`
export const frozenPrBody = (g, { issue }) => `${mark("spec-frozen", { issue: Number(issue), version: g.version, why: g.why })}\n${T.approval.noticePr(g.text)}`
