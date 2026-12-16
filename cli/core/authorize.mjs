// Who handed an issue to the executor, and what of the issue the executor may be given
// (authorize.work in the config). Pure: the tick and the executor read the events and pass them in.
//
// A work label hands an issue over only through the newest `labeled` event of that label: taken
// off and put on again, the new event is the one that counts. It counts when one of the people
// allowed made it, never a bot. An issue with more than one work label is handed over by the
// newest event of them that counts. Nothing records the body as it was at that moment (GitHub's
// issue events do not record edits), so what the executor is given is fixed when it starts (the
// work order) and checked again before anything is pushed.
import { workLabels } from "./config.mjs"
import { digest } from "./handoff.mjs"
import { T } from "./text.mjs"

const lower = (s) => String(s || "").toLowerCase()
const time = (t) => (typeof t === "string" && t ? Date.parse(t) : NaN)
const newer = (a, b) => time(b.at) > time(a.at) || (time(b.at) === time(a.at) && Number(b.id) > Number(a.id))

export const strictWork = (config) => config?.authorize?.work?.strict === true

// The labeled events of the work labels, as GET issues/{n}/events lists them: [{ id, label, by, bot, at }].
export function labeledEvents(events, labels) {
  return (events || [])
    .filter((e) => e?.event === "labeled" && labels.includes(e.label?.name))
    .map((e) => ({ id: e.id ?? null, label: e.label.name, by: String(e.actor?.login || ""), bot: e.actor?.type === "Bot", at: String(e.created_at || "") }))
}

// labels: the labels of the way in that the issue carries; events: labeledEvents(), null = not
// readable; people: the logins whose label counts; bots: the pipeline's own logins; text: how
// the reasons are worded (T.auth, said of the work label; the ask way in has its own).
// -> { ok: true, event: { id, label, by, at } } | { ok: false, why, reason }
export function authorization({ labels, events, people, bots = null, text = T.auth }) {
  const A = text
  if (!Array.isArray(events)) return { ok: false, why: "unreadable", reason: A.unreadable }
  const may = new Set((people || []).map(lower))
  const own = new Set((bots || []).map(lower))
  let yes = null
  let no = null
  for (const label of labels) {
    const mine = events.filter((e) => e.label === label)
    if (!mine.length) {
      no ||= { why: "no_event", reason: A.noEvent(label) }
      continue
    }
    // An event without its time cannot be put in order: which one is the newest is not known.
    if (mine.some((e) => !Number.isFinite(time(e.at)))) {
      no ||= { why: "incomplete", reason: A.incomplete(label) }
      continue
    }
    const e = mine.reduce((a, b) => (newer(a, b) ? b : a))
    const by = String(e.by || "")
    if (!by || e.id === null || e.id === undefined || e.id === "") no ||= { why: "incomplete", reason: A.incomplete(label) }
    else if (e.bot || /\[bot\]$/i.test(by) || own.has(lower(by))) no ||= { why: "bot", reason: A.bot(label, by) }
    else if (!may.has(lower(by))) no ||= { why: "not_allowed", reason: A.notAllowed(label, by) }
    else if (!yes || newer(yes, e)) yes = { id: e.id, label, by, at: e.at }
  }
  if (yes) return { ok: true, event: yes }
  return { ok: false, ...(no || { why: "no_event", reason: A.noEvent("") }) }
}

// The work way in: issue = { number, labels: [name], labeled: labeledEvents() | null }.
// The owners and authorize.work.people may hand work over.
export function handedOver(config, issue, bots = null) {
  const labels = workLabels(config).filter((l) => (issue?.labels || []).includes(l))
  if (!labels.length) return { ok: false, why: "no_label", reason: T.auth.noLabel(issue?.number) }
  return authorization({ labels, events: issue.labeled, people: [...(config.owners || []), ...(config.authorize?.work?.people || [])], bots })
}

// The comments the executor may be shown under the hand-over `event`: those written and last
// edited before it, and the pipeline's own records of an owner's decision (bots: its logins;
// not known, then none, since a typed one cannot be told from them). A comment of the same
// second as the label, or without a readable time, is left out: which came first is not known.
export function commentsBefore(comments, event, bots = null) {
  const at = time(event?.at)
  const own = new Set((bots || []).map(lower))
  return (comments || []).filter((c) => (own.has(lower(c?.user?.login)) && /<!-- pipeline-decision /.test(String(c?.body || ""))) || (time(c?.created_at) < at && time(c?.updated_at) < at))
}

// What a run was given of the issue itself, to tell later whether it is still the same.
export const issueDigest = (issue) => digest(JSON.stringify([String(issue?.title ?? ""), String(issue?.body ?? "")]))
