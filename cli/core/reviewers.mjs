// Who reviews: `agents.reviewer` is one agent CLI ("claude") or a chain of reviewers, tried in
// order. A link of the chain is an agent CLI the engine has an adapter for, or a command of
// the team's own (cli/io/command.mjs). A reviewer that could not be used cools down in the
// ledger like any agent CLI (cli/core/ledger.mjs agentCooldown), and while it does, the next
// link reviews in its place.
import { agentCooldown } from "./ledger.mjs"

export const LINK_KEYS = ["cli", "command", "name", "model", "runs_on"]
export const LINK_NAME = /^[a-z][a-z0-9_-]{0,30}$/
const RUNNER_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const filled = (v) => typeof v === "string" && v.trim() !== ""

// The name a command link goes by when it has none: its file name without the extension.
export const commandName = (command) =>
  String(command || "")
    .trim()
    .split(/\s+/)[0]
    .split("/")
    .pop()
    .replace(/\.[A-Za-z0-9]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 31)

const labelsOf = (v) => (filled(v) ? [v.trim()] : Array.isArray(v) ? v.map((x) => String(x).trim()) : [])

// What is wrong with a value of agents.reviewer ("" = nothing). clis: the CLIs with an adapter.
export function reviewerProblem(v, clis) {
  if (typeof v === "string") return clis.includes(v) ? "" : `must be one of: ${clis.join(", ")}, or a list of reviewers`
  if (!Array.isArray(v) || !v.length) return `must be one of: ${clis.join(", ")}, or a list of reviewers`
  if (v.length > 5) return "a chain of more than 5 reviewers is not accepted"
  const names = []
  for (const [i, e] of v.entries()) {
    const at = `entry ${i + 1}`
    if (!isMap(e)) return `${at} must be a reviewer: { cli: ... } or { command: ... }`
    const extra = Object.keys(e).filter((k) => !LINK_KEYS.includes(k))
    if (extra.length) return `${at} has an unknown key "${extra[0]}" (a reviewer takes ${LINK_KEYS.join(", ")})`
    const isCli = e.cli !== undefined
    if (isCli === (e.command !== undefined)) return `${at} must have either cli or command`
    if (isCli && !clis.includes(e.cli)) return `${at}: cli must be one of: ${clis.join(", ")}`
    if (isCli && e.name !== undefined) return `${at}: a cli goes by its own name; name is for a command`
    if (!isCli && (!filled(e.command) || /[\n\r\0]/.test(e.command))) return `${at}: command must be the path of a program, on one line`
    if (e.name !== undefined && !(typeof e.name === "string" && LINK_NAME.test(e.name))) return `${at}: name must be lowercase letters, digits, "-" and "_", starting with a letter`
    const name = isCli ? e.cli : e.name || commandName(e.command)
    if (!LINK_NAME.test(name)) return `${at}: give the command a name (no usable one can be made from "${e.command}")`
    if (!isCli && clis.includes(name)) return `${at}: a command cannot be named ${name}, that is an agent CLI; give it another name`
    if (names.includes(name)) return `${at}: there is already a reviewer called ${name} in the chain`
    names.push(name)
    if (e.model !== undefined && typeof e.model !== "string") return `${at}: model must be a string`
    if (e.runs_on !== undefined) {
      const labels = labelsOf(e.runs_on)
      if (!labels.length || !labels.every((l) => RUNNER_LABEL.test(l))) return `${at}: runs_on must be a runner label or a list of runner labels`
    }
  }
  return ""
}

// config -> [{ name, cli | command, model, runsOn: [label] }], never empty.
// The one-CLI form takes its model from models.reviewer; a link of a chain names its own.
export function reviewerChain(config) {
  const v = config?.agents?.reviewer
  if (!Array.isArray(v)) return [{ name: v || "claude", cli: v || "claude", model: String(config?.models?.reviewer || ""), runsOn: [] }]
  return v.map((e) => ({
    name: e.cli || e.name || commandName(e.command),
    ...(e.cli ? { cli: e.cli } : { command: String(e.command).trim() }),
    model: String(e.model || ""),
    runsOn: labelsOf(e.runs_on),
  }))
}

// The agent CLI of the roles that need one and are not reviews (the answerer): the first
// link that is a CLI. null when every reviewer is a command.
export const firstCli = (config) => reviewerChain(config).find((l) => l.cli) || null

// Which link reviews now: the first that is not cooling down; the last one when all are.
// -> { link, index, last, skipped: [{ name, reason, until }] }
export function pickReviewer(chain, entries, now = new Date()) {
  const skipped = []
  for (const [index, link] of chain.entries()) {
    const last = index === chain.length - 1
    const c = agentCooldown(entries, now, link.name)
    if (c?.cooling && !last) {
      skipped.push({ name: link.name, reason: c.reason, until: c.until })
      continue
    }
    return { link, index, last, skipped }
  }
  return { link: chain[chain.length - 1], index: chain.length - 1, last: true, skipped }
}

// The cooldown that holds every review: only when each link of the chain is cooling down
// (then the one that ends first). null = some reviewer can be used now.
export function reviewersCooldown(chain, entries, now = new Date()) {
  const all = chain.map((l) => agentCooldown(entries, now, l.name))
  if (!all.every((c) => c?.cooling)) return null
  return all.reduce((a, b) => (Date.parse(a.until) <= Date.parse(b.until) ? a : b))
}

// ---------- models.strict: writer and reviewer told apart by model ----------

// The reason a link is passed over in `skipped` when it would run the writer's model.
const SAME_MODEL = "same_model"

// Which model a name stands for: the model models.aliases lists it under, else the name itself.
// Nothing else makes two names one model: not a CLI's name, not names that look alike.
export function modelId(name, aliases) {
  const n = String(name ?? "").trim()
  if (!n || !isMap(aliases)) return n
  for (const [model, names] of Object.entries(aliases)) if (model.trim() === n || (Array.isArray(names) && names.some((x) => String(x).trim() === n))) return model.trim()
  return n
}

// What is wrong with models.aliases ("" = nothing): { <model>: [<its other names>] }, each name of one model only.
export function aliasesProblem(v) {
  if (!isMap(v)) return "must be a map of a model to the list of its other names"
  const owner = new Map()
  for (const [model, names] of Object.entries(v)) {
    if (!Array.isArray(names) || !names.every(filled)) return `${model} must be a list of names (quote numbers)`
    for (const n of [model, ...names].map((x) => x.trim())) {
      if (owner.has(n) && owner.get(n) !== model) return `"${n}" is a name of both ${owner.get(n)} and ${model}`
      owner.set(n, model)
    }
  }
  return ""
}

// Is a review independent of the change's writer, by model?
//   writer:   the model the executor is expected to run (models.executor)
//   expected: the model the reviewer that reviewed is expected to run
//   reported: the models its CLI said it ran (usage.models; [] = it said none). A report is not
//             proof: Codex repeats the model it was given, and a command says what it likes.
//   truncated: the report was longer than could be kept (usage.models_truncated)
// -> { held: "" | "same" | "conflict", why: "" | "same" | "writer" | "truncated" | "other", model }
//   same:     the reviewer is expected to run the writer's model
//   conflict: its CLI reported the writer's model ("writer"), more than could be checked
//             ("truncated": the writer's may be among the rest), or not the one expected ("other")
// Nothing reported: judged by what is expected. A helper model reported next to the expected one is no conflict.
export function modelCheck({ writer, expected, reported = [], aliases = {}, truncated = false }) {
  const w = modelId(writer, aliases)
  const e = modelId(expected, aliases)
  const got = [...new Set((reported || []).map((m) => modelId(m, aliases)).filter(Boolean))]
  if (w === e) return { held: "same", why: "same", model: w }
  if (got.includes(w)) return { held: "conflict", why: "writer", model: w }
  if (truncated) return { held: "conflict", why: "truncated", model: "" }
  if (got.length && !got.includes(e)) return { held: "conflict", why: "other", model: got.join(", ") }
  return { held: "", why: "", model: "" }
}

// pickReviewer, unless the link it picks is one to avoid (models.strict: it would run the
// writer's model) and a link after it can review now and is not: then that one, with the
// avoided link among the skipped (reason SAME_MODEL). With none such, the pick stands.
export function pickIndependent(chain, entries, now, avoid) {
  const pick = pickReviewer(chain, entries, now)
  if (!avoid(pick.link)) return pick
  const skipped = [...pick.skipped]
  for (let index = pick.index; index < chain.length; index++) {
    const link = chain[index]
    const c = agentCooldown(entries, now, link.name)
    if (index > pick.index && !c?.cooling && !avoid(link)) return { link, index, last: index === chain.length - 1, skipped }
    skipped.push(c?.cooling ? { name: link.name, reason: c.reason, until: c.until } : { name: link.name, reason: SAME_MODEL, until: "" })
  }
  return pick
}
