// Answers in an owner's own words (answers.agent). Pure.
//
// An owner who answers a decision item with a sentence instead of an option letter gets it
// read by an agent (cli/roles/answer.mjs) with read-only tools. What the agent may make of it
// is narrow: one existing option (with the owner's instructions, for an option that takes a
// sentence), a new plain issue, or a question back. Nothing else: it cannot merge, close or
// dispatch anything by itself. Its reading is posted on the item as an `interpreted` mark
// with the words it read; the tick applies a choice only after answers.apply_after_minutes,
// and only when no owner wrote on the item since, so a wrong reading can be corrected.
//
// interpreted mark: { comment, action: "choose" | "new_issue" | "ask" | "failed", key?, text?, issue? }
//   comment: the id of the owner's comment it reads; issue: the issue opened for new_issue
import { mark } from "./marks.mjs"
import { ANSWERS_TEXT as TEXT } from "./text.mjs"

export const ANSWER_ACTIONS = ["choose", "new_issue", "ask"]
const MAX_TEXT = 1500
const MAX_TITLE = 120
const MAX_BODY = 6000

// Text from the agent that ends up on GitHub: no marks (they are HTML comments), no mentions
// that would notify people.
const safe = (s, n) =>
  String(s ?? "")
    .replace(/\r/g, "")
    .replace(/<!--/g, "&lt;!--")
    .replace(/@(?=[A-Za-z0-9-])/g, "@​")
    .trim()
    .slice(0, n)
const line = (s, n) => safe(String(s ?? "").replace(/\s+/g, " "), n)

// The agent's output, checked against the item. -> { action, key, text, title, body, question, reading } | { invalid: why }
export function validateInterpretation(out, item) {
  if (!out || typeof out !== "object" || Array.isArray(out)) return { invalid: TEXT.invalid.noOutput }
  const action = String(out.action || "")
  if (!ANSWER_ACTIONS.includes(action)) return { invalid: TEXT.invalid.action(line(action, 40)) }
  const reading = line(out.reading, 300)
  const base = { action, key: "", text: "", title: "", body: "", question: "", reading }
  if (action === "choose") {
    const key = String(out.key || "").trim().toUpperCase()
    const opt = (item?.options || []).find((o) => o.key === key)
    if (!opt) return { invalid: TEXT.invalid.key(line(out.key, 10)) }
    const text = opt.needsText || opt.action === "rework" || opt.action === "retry" ? line(out.text, MAX_TEXT) : ""
    if (opt.needsText && !text) return { invalid: TEXT.invalid.needsText(key) }
    return { ...base, key, text }
  }
  if (action === "new_issue") {
    const title = line(out.issue_title, MAX_TITLE)
    if (!title) return { invalid: TEXT.invalid.noTitle }
    return { ...base, title, body: safe(out.issue_body, MAX_BODY) }
  }
  const question = line(out.question, 500)
  if (!question) return { invalid: TEXT.invalid.noQuestion }
  return { ...base, question }
}

// The comment that records a reading on the item (or that it failed: action "failed", why).
//   v: validateInterpretation's result; comment: { id, by }; issue: the number opened for new_issue
export function interpretedComment(v, { comment, by, issue = 0, applyAfter = 0, why = "" }) {
  // why may quote the agent's machine (a crash reason): it is cleaned like the agent's own text.
  if (v.invalid || why) return `${mark("interpreted", { comment, action: "failed" })}\n${TEXT.comment.failed(by, line(why || v.invalid, 600))}`
  const m = { comment, action: v.action, ...(v.key ? { key: v.key } : {}), ...(v.text ? { text: v.text } : {}), ...(issue ? { issue } : {}) }
  const head = `${mark("interpreted", m)}\n${TEXT.comment.reading(by, v.reading)}`
  if (v.action === "choose") return `${head}\n\n${TEXT.comment.choose(v.key, v.text, applyAfter)}`
  if (v.action === "new_issue") return `${head}\n\n${TEXT.comment.newIssue(issue)}`
  return `${head}\n\n${TEXT.comment.ask(v.question)}`
}
