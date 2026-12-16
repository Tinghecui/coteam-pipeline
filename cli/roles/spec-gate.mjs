// Reading a drafted spec as core/approval.mjs specGate wants it: for the tick (a pull request
// whose issue is not a work issue now) and the reviewer (a row of a drafted spec).
import { specGate, specGateOn } from "../core/approval.mjs"
import { labeledEvents } from "../core/authorize.mjs"
import { workLabels } from "../core/config.mjs"
import { isGeneratedSpec } from "../core/features.mjs"
import { markAuthors } from "../core/marks.mjs"

const names = (labels) => (labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean)

// Issue n as specGate reads it; null when it is not a drafted spec. An issue that is not there
// any more is { number, missing }, one that cannot be read { number, unreadable }: which of the
// two it is cannot be told from a spec that was never read.
export function readSpec(gh, n, config, authors) {
  let issue
  try {
    issue = gh.get(`issues/${n}`)
  } catch (e) {
    return /\b(404|410)\b|Not Found|Gone/i.test(String(e?.message || e)) ? { number: n, missing: true } : { number: n, unreadable: true }
  }
  if (!isGeneratedSpec(issue, authors)) return null
  let comments
  try {
    comments = gh.list(`issues/${n}/comments?per_page=100`)
  } catch {
    return { number: n, unreadable: true }
  }
  let labeled = null
  try {
    labeled = labeledEvents(gh.list(`issues/${n}/events?per_page=100`), workLabels(config))
  } catch {
    // not readable: specGate says so
  }
  return { number: n, state: issue.state, title: issue.title, body: issue.body, labels: names(issue.labels), user: issue.user, labeled, comments, issue }
}

// The reviewer: why a pipeline pull request on row `row` of issue `issue` is not reviewed now.
// -> null (not a drafted spec, or labels.feature is off) | { hold: "" , issue } | { hold: why }
export function specHold(io, { issue, row }) {
  if (!specGateOn(io.config) || !issue || !row) return null
  const authors = markAuthors(io.botLogin, io.env?.PIPELINE_BOT)
  const s = readSpec(io.gh, issue, io.config, authors)
  if (!s) return null
  const g = specGate(io.config, s, authors)
  return g.ok ? { hold: "", issue: s.issue } : { hold: g.text }
}
