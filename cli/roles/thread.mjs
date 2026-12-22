// An issue's comments as the two models are given them: the executor, and the reviewer of what
// it pushed.
//
// The reviewer is given the comments the executor was given, no more and no fewer. With fewer, a
// change an owner asked for in a comment reads as one nobody asked for. With more, it would hold
// the change to words the executor never saw, or that no hand-over covers (authorize.work: only
// what was there when the label was put on counts). People go on writing while a run is at work
// and after it, and the label may be put on again, so this cannot be worked out from the thread
// as it stands at the review: the run's ledger line says which comments they were and what they
// said (`comments`), and the reviewer's prompt is made from that.
import { digest } from "../core/handoff.mjs"
import { humanComments } from "../core/prompts.mjs"

const lower = (s) => String(s || "").toLowerCase()
const isDecision = (c) => /<!-- pipeline-decision /.test(String(c?.body || ""))
const textId = (c) => digest(String(c?.body ?? "")).slice(0, 16)

// Is this login an owner? config.owners, or (when that is empty) an admin or maintainer.
export function isOwner(io, login) {
  const owners = (io.config.owners || []).map(lower)
  if (owners.length) return owners.includes(lower(login))
  try {
    const p = io.gh.get(`collaborators/${encodeURIComponent(login)}/permission`)
    return ["admin", "maintain"].includes(String(p?.role_name || p?.permission || ""))
  } catch {
    return false
  }
}

// Of `comments`, those a model is shown (prompts.mjs humanComments; max: how many), each with
// what its author's word counts for in `standing`: "owner"; "decision", the pipeline's own
// record of one (authors: its logins; not known, then none, a typed one cannot be told from it);
// or "" for anyone else.
export function shownComments(io, comments, authors, max) {
  const own = (authors || []).map(lower)
  const owners = new Map()
  return humanComments(comments, max).map(({ comment: c }) => {
    const by = lower(c.user?.login)
    if (own.includes(by) && isDecision(c)) return { ...c, standing: "decision" }
    if (!owners.has(by)) owners.set(by, by !== "" && isOwner(io, by))
    return { ...c, standing: owners.get(by) ? "owner" : "" }
  })
}

// Of a pull request's comments, the decisions the executor of a rework is given (with the
// reviewer's feedback): what an owner answered about it.
export const decisionsGiven = (prComments) => (prComments || []).filter(isDecision).slice(-3)

// What the ledger line of a run says of the comments its executor was shown.
export const commentRecord = (shown) => shown.map((c) => ({ id: c.id, text: textId(c) }))

// For the reviewer of pull request `pr`: the comments the executor was shown in the run that
// last pushed to it (entries: the ledger), as far as they still say what they said then, the
// issue's and the decisions on the pull request (prComments) in the order they were written.
// -> { comments, lost }: lost = how many were edited or deleted since, or could not be read.
// Without a record (none was shown, or a version before v0.8.1 ran) nothing is read.
export function commentsGiven(io, { issue, pr, prComments, entries, authors }) {
  const run = (entries || []).findLast((e) => e?.role === "executor" && Number(e.pr) === pr && (e.outcome === "pr" || e.outcome === "rework") && e.by !== "hook")
  // The ledger could not be read, or not be written by that run.
  if (!run) io.log(`review #${pr}: no ledger line of the run that wrote it, so which comments its executor was given is not on record; the reviewer is given none`)
  const record = Array.isArray(run?.comments) ? run.comments : []
  if (!record.length) return { comments: [], lost: 0 }
  let now = []
  try {
    now = io.gh.list(`issues/${issue}/comments?per_page=100`)
  } catch (e) {
    io.log(`review #${pr}: the comments of #${issue} were not read (${String(e?.message || e).split("\n")[0].slice(0, 300)}), reviewing without them`)
  }
  const byId = new Map([...now, ...(prComments || [])].map((c) => [String(c?.id), c]))
  const same = record
    .flatMap((r) => {
      const c = byId.get(String(r?.id))
      return c && textId(c) === r.text ? [c] : []
    })
    .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || Number(a.id) - Number(b.id))
  return { comments: shownComments(io, same, authors, record.length), lost: record.length - same.length }
}
