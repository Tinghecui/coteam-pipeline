// `.coteam/pipeline.yml` -> validated config.
//
// Layers, later wins: DEFAULTS < preset < the user's file. Maps merge key by key; lists and
// scalars are replaced as a whole (a user who writes `risk.forbidden` owns the whole list).
// Every problem is collected and reported in one Error, so the owner fixes the file in one
// go instead of one failed CI run per typo.
import { hookProblem } from "./hooks.mjs"
import { aliasesProblem, modelId, reviewerChain, reviewerProblem } from "./reviewers.mjs"
import { globMatch } from "./release.mjs"
import { LOCALES, useLocale } from "./text.mjs"
import { parseYaml } from "./yaml.mjs"

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const filled = (v) => typeof v === "string" && v.trim() !== ""

function deepFreeze(v) {
  if (v && typeof v === "object") Object.values(v).forEach(deepFreeze)
  return Object.freeze(v)
}

// The engine's own fallbacks. They name no stack and no model (those belong in presets),
// and they are the cautious end of every choice: nothing merges without a human and no
// decision is taken by default until a preset or the user says otherwise.
export const DEFAULTS = deepFreeze({
  version: 1,
  preset: null,
  mode: "record",
  // What the pipeline writes to people in (comments, decision items, the board, PR descriptions), and
  // the spec issue format it reads besides the English one: a language pack of cli/locales/.
  language: "en",
  base: "main",
  owners: [],
  // preview: a shell line that leaves screenshots in $PIPELINE_PREVIEW_DIR (core/previews.mjs); "" = none.
  stack: { setup: [], test: "", check: [], ui_paths: [], preview: "" },
  // The agent CLI each role runs: "claude" (Claude Code) or "codex" (the Codex CLI).
  agents: { executor: "claude", reviewer: "claude" },
  // "" = let the agent CLI use its own default model.
  // strict: true = the writer and the reviewer count as independent by the models they are
  // expected to run (executor, reviewer or each reviewer's own model, all of which must then be
  // named), not by their CLIs. A review by the writer's model, or one whose CLI reports a model
  // that contradicts that, is no approval: an owner releases that commit (cli/core/reviewers.mjs modelCheck).
  // aliases: { <model>: [<its other names>] }, the only way two names are one model.
  models: { executor: "", reviewer: "", strict: false, aliases: {} },
  // independent: true = refuse a configuration in which one CLI both writes and reviews.
  // shadow: branch prefixes of pull requests that are not the pipeline's and still get its
  // review, as a comment and nothing else (no status, no label, no merge, no rework).
  // people: true = every other pull request of this repository into the base branch (a
  // person's, or a session they ran) gets the review as its commit status: approved is success
  // at every level, the level is a label. Nothing is merged, sent back or put to an owner.
  // people_blocks: true = on those pull requests a rejection or "could not decide" is failure
  // and a review that did not run is error; false = the status is always success and its
  // description says what the review found (the review does not hold the merge).
  // agent_branches: branch prefixes of pull requests that agents open outside this pipeline
  // (another scheduler's); they are never taken for a person's.
  review: { independent: false, shadow: [], people: false, people_blocks: false, agent_branches: [] },
  // Commands of the repository's own, run at fixed moments (cli/core/hooks.mjs). "" = none.
  hooks: { review_extra: "", resolve_conflict: "", round_before: "", round_after: "" },
  // forbidden_except_new: files the executor may add under `forbidden` (not change or delete).
  risk: { forbidden: [".github/**", ".coteam/**"], forbidden_except_new: [], level3: [], level2: [], level1: [] },
  // base_checks: checks and commit statuses that tell how the base branch is doing, not the
  // pull request (a gate that goes red on every open PR when the base is red). A merge still
  // waits for them to be green; their failing is never sent back to the executor.
  // log_repos: other repositories ("owner/name") whose GitHub Actions logs a failed check may
  // link to and the executor is shown. This repository's own are always read.
  // flaky_reruns: how many times the failed jobs of a pull request's CI are run again before
  // the failure is sent back to the executor (0 = never; GitHub Actions checks only).
  ci: { base_checks: [], log_repos: [], flaky_reruns: 0 },
  // require_up_to_date: a pull request behind the base branch is brought up to date before
  // it is merged (GitHub's update-branch); its review carries over unless the base changed
  // files the pull request changes too.
  merge: { method: "squash", auto_max_level: 0, default_after_hours: 0, act_on_recommendation: false, require_up_to_date: false },
  // on_merge: "close" = an issue is closed once all its work is merged; "verify" = it stays
  // open with labels.verify until an owner has checked the result and closes it.
  // followups: true = when the pipeline merges a pull request whose review noted things that
  // did not block it, they are put in an issue of their own (labels.followup) for a person to sort.
  issues: { on_merge: "close", followups: false },
  // tag: after a round that merged pipeline pull requests, tag the newest merge commit
  // <prefix><next version> and publish a GitHub Release. track: the tag pattern whose newest
  // version counts as "released" on the board ("" = "<prefix>*" when tag is on, else off).
  release: { tag: false, prefix: "v", track: "" },
  // agent: an owner's answer to a decision item in their own words (not an option letter) is
  // read by an agent (the reviewer's CLI and model, read-only). apply_after_minutes: a choice
  // it read is applied this long after it said so (at least 5 minutes), unless an owner writes on the item before.
  answers: { agent: false, apply_after_minutes: 15 },
  // Who may start paid work, per way in. work.strict: false = a work label is enough, whoever put
  // it on (as before); true = only the newest `labeled` event of a work label counts, made by an
  // owner or one of work.people and never by a bot. The executor is then shown only the comments
  // written before that event (and the reviewer the same ones: cli/roles/thread.mjs), and its
  // result is pushed only while that event and the issue's title and body are still what the run
  // started from (cli/core/authorize.mjs).
  // ask.people: a question (labels.ask) is always held to the same rule; besides the owners,
  // these logins may put that label on. Empty = the owners only.
  // feature.people: the same for a feature request (labels.feature): who may have a spec drafted.
  // Approving that spec (the work label on it) is for an owner only.
  authorize: { work: { strict: false, people: [] }, ask: { people: [] }, feature: { people: [] } },
  limits: {
    max_parallel: 2,
    max_rework: 4,
    issue_max_runs: 5,
    issue_max_usd: 20,
    daily_usd: 30,
    // 0 = no limit on the number of runs, only on the money (daily_usd).
    daily_runs: 0,
    executor_minutes: 120,
    reviewer_minutes: 20,
  },
  labels: {
    work: "pipeline",
    // More labels that hand an issue to the pipeline exactly as labels.work does.
    work_also: [],
    // Put on an issue by an owner (or a login of authorize.ask.people): the question in it is answered
    // from the code, read-only (cli/roles/ask.mjs). "" = off.
    ask: "",
    // Put on an issue by an owner (or a login of authorize.feature.people): the request in it is
    // drafted, read-only, into a spec issue of its own, or one question is asked back
    // (cli/core/features.mjs). Nothing is worked on until an owner puts the work label on the spec. "" = off.
    feature: "",
    decide: "pipeline:decide",
    approved: "pipeline:approved",
    redo: "pipeline:redo",
    followup: "pipeline:followup",
    level_prefix: "level:",
    board: "pipeline:board",
    verify: "pipeline:verify",
    released: "pipeline:released",
    release_minor: "release:minor",
    release_major: "release:major",
  },
  status_context: "pipeline/review",
  branch_prefix: "pipeline/",
  // The status board: one issue the tick rewrites with what every piece of work waits for.
  board: true,
  // A self-hosted runner for the agent's job of a public repository is refused unless this says otherwise.
  self_hosted: { allow_public: false },
})

// Preset names become file names (`presets/<name>.yml`), so they must not be able to walk out of that directory.
const PRESET_NAME = /^[a-z0-9][a-z0-9_-]*$/

// Validators return "" when the value is fine, otherwise what it must be.
const str = (v) => (filled(v) ? "" : "must be a non-empty string")
const text = (v) => (typeof v === "string" ? "" : "must be a string")
const list = (v) => (Array.isArray(v) && v.every(filled) ? "" : "must be a list of non-empty strings (quote numbers)")
const oneOf = (...xs) => (v) => (xs.includes(v) ? "" : `must be one of: ${xs.join(", ")}`)
const int = (min, max = Infinity) => (v) =>
  Number.isInteger(v) && v >= min && v <= max ? "" : `must be a whole number ${max === Infinity ? `>= ${min}` : `from ${min} to ${max}`}`
const positive = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? "" : "must be a number > 0")
const yesNo = (v) => (typeof v === "boolean" ? "" : "must be true or false")
const nonNegative = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? "" : "must be a number >= 0")
const prefixes = (v) => list(v) || (v.every((x) => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(x)) ? "" : "must be a list of branch name prefixes such as team/")

// A list of risk.level1/2/3: globs, or rules { paths, diff_matches, when, why } (cli/core/policy.mjs).
const RULE_KEYS = ["paths", "diff_matches", "when", "why"]
const regexProblem = (src) => {
  try {
    new RegExp(src, "i")
    return ""
  } catch (e) {
    return e.message
  }
}
const riskList = (v) => {
  if (!Array.isArray(v)) return "must be a list of globs, or of rules with paths and diff_matches"
  for (const [i, e] of v.entries()) {
    if (filled(e)) continue
    const at = `entry ${i + 1}`
    if (!isMap(e)) return `${at} must be a glob (a non-empty string) or a rule with paths and diff_matches`
    const extra = Object.keys(e).filter((k) => !RULE_KEYS.includes(k))
    if (extra.length) return `${at} has an unknown key "${extra[0]}" (a rule takes ${RULE_KEYS.join(", ")})`
    if (list(e.paths) || !e.paths.length) return `${at}: paths must be a list of globs`
    if (e.when !== undefined && e.when !== "added") return `${at}: when must be "added" (the rule then holds only for files the change adds)`
    if (e.diff_matches === undefined && e.when === undefined) return `${at}: a rule needs diff_matches or when (a rule with neither is just its globs: list them as they are)`
    if (e.diff_matches !== undefined && !filled(e.diff_matches)) return `${at}: diff_matches must be a regular expression`
    const bad = e.diff_matches === undefined ? "" : regexProblem(e.diff_matches)
    if (bad) return `${at}: diff_matches is not a valid regular expression (${bad})`
    if (e.why !== undefined && text(e.why)) return `${at}: why must be a string`
  }
  return ""
}

// The agent CLIs the engine has an adapter for (cli/io/agents.mjs).
// Every label that hands an issue to the pipeline: labels.work first, then labels.work_also.
export const workLabels = (config) => [...new Set([config?.labels?.work, ...(config?.labels?.work_also || [])].filter(Boolean))]
// The prefix of review.shadow a branch is on ("" = none): a pull request that gets the review as a second opinion.
export const shadowPrefix = (ref, config) => (String(ref || "").startsWith(config?.branch_prefix || "\0") ? "" : (config?.review?.shadow || []).find((s) => s && String(ref || "").startsWith(s)) || "")
// Which review a pull request's head branch gets; the tick and the reviewer both ask here.
//   "managed": on branch_prefix, the pipeline's own work
//   "shadow":  on a prefix of review.shadow, a second opinion (a comment)
//   "people":  with review.people, any other branch but review.agent_branches: the review as the commit status
//   "":        none
// Whether the pull request is from this repository, into the base branch and ready is the caller's to check.
export function reviewKind(ref, config) {
  const r = String(ref || "")
  if (r.startsWith(config?.branch_prefix || "\0")) return "managed"
  if (shadowPrefix(r, config)) return "shadow"
  if (!r || config?.review?.people !== true || (config.review.agent_branches || []).some((a) => a && r.startsWith(a))) return ""
  return "people"
}
export const hasWorkLabel = (names, config) => workLabels(config).some((l) => (names || []).includes(l))

export const AGENT_CLIS = ["claude", "codex"]

const SCHEMA = {
  version: (v) => (v === 1 ? "" : "must be 1"),
  preset: (v) => (v === null || (typeof v === "string" && PRESET_NAME.test(v)) ? "" : "must be a preset name (lowercase letters, digits, - and _)"),
  mode: oneOf("off", "record", "on"),
  language: oneOf(...Object.keys(LOCALES)),
  base: str,
  owners: list,
  stack: { setup: list, test: text, check: list, ui_paths: list, preview: text },
  // reviewer: one CLI, or a chain of reviewers tried in order (cli/core/reviewers.mjs).
  agents: { executor: oneOf(...AGENT_CLIS), reviewer: (v) => reviewerProblem(v, AGENT_CLIS) },
  models: { executor: text, reviewer: text, strict: yesNo, aliases: aliasesProblem },
  hooks: { review_extra: hookProblem, resolve_conflict: hookProblem, round_before: hookProblem, round_after: hookProblem },
  review: { independent: yesNo, shadow: prefixes, people: yesNo, people_blocks: yesNo, agent_branches: prefixes },
  risk: { forbidden: list, forbidden_except_new: list, level3: riskList, level2: riskList, level1: riskList },
  ci: { base_checks: list, log_repos: (v) => list(v) || (v.every((x) => /^[\w.-]+\/[\w.-]+$/.test(x)) ? "" : "must be a list of owner/name"), flaky_reruns: int(0, 5) },
  merge: {
    method: oneOf("squash", "merge", "rebase"),
    // Level 3 is released by an owner and nobody else, so it can never be in the automatic range.
    auto_max_level: int(0, 2),
    default_after_hours: nonNegative,
    act_on_recommendation: yesNo,
    require_up_to_date: yesNo,
  },
  issues: { on_merge: oneOf("close", "verify"), followups: yesNo },
  answers: { agent: yesNo, apply_after_minutes: int(5, 10080) },
  authorize: { work: { strict: yesNo, people: list }, ask: { people: list }, feature: { people: list } },
  release: {
    tag: yesNo,
    prefix: (v) => (typeof v === "string" && /^[A-Za-z0-9._/-]*$/.test(v) && !v.includes("..") ? "" : "must be a tag prefix such as v (letters, digits, . _ / -)"),
    track: (v) => (typeof v === "string" && /^[A-Za-z0-9._/*-]*$/.test(v) && !v.includes("..") ? "" : "must be a tag pattern such as v* (letters, digits, . _ / - and *)"),
  },
  limits: {
    max_parallel: int(1),
    max_rework: int(0),
    issue_max_runs: int(1),
    issue_max_usd: positive,
    daily_usd: positive,
    daily_runs: int(0),
    executor_minutes: int(1),
    reviewer_minutes: int(1),
  },
  labels: { work: str, work_also: list, ask: text, feature: text, decide: str, approved: str, redo: str, followup: str, level_prefix: str, board: str, verify: str, released: str, release_minor: str, release_major: str },
  status_context: str,
  branch_prefix: (v) => (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(v) ? "" : "must be a branch name prefix such as pipeline/"),
  board: yesNo,
  self_hosted: { allow_public: yesNo },
}

// Unknown keys are errors, not ignored: `auto_max_levle: 0` silently falling back to a
// more permissive default is exactly the mistake this file must not allow.
function unknownKeys(doc, schema, path, source, problems) {
  for (const key of Object.keys(doc)) {
    if (!Object.hasOwn(schema, key)) problems.push(`${source}: unknown key "${path}${key}"`)
    else if (isMap(schema[key]) && isMap(doc[key])) unknownKeys(doc[key], schema[key], `${path}${key}.`, source, problems)
  }
}

function validate(value, schema, path, problems) {
  for (const [key, rule] of Object.entries(schema)) {
    const v = value[key]
    if (isMap(rule)) {
      if (isMap(v)) validate(v, rule, `${path}${key}.`, problems)
      else problems.push(`${path}${key}: must be a map`)
    } else {
      const msg = rule(v)
      if (msg) problems.push(`${path}${key}: ${msg} (got ${JSON.stringify(v ?? null)})`)
    }
  }
}

function merge(base, over) {
  if (!isMap(base) || !isMap(over)) return structuredClone(over)
  const out = structuredClone(base)
  for (const [k, v] of Object.entries(over)) out[k] = Object.hasOwn(base, k) ? merge(base[k], v) : structuredClone(v)
  return out
}

function parseDoc(text, source, problems) {
  try {
    const doc = parseYaml(text)
    if (isMap(doc)) return doc
    problems.push(`${source}: the top level must be a map`)
  } catch (e) {
    problems.push(`${source}: ${e.message}`)
  }
  return {}
}

function crossChecks(c, problems) {
  const { limits, labels, agents, models, review, release, stack } = c
  // Screenshots are taken only of changes to ui_paths; without them the command would never run.
  if (isMap(stack) && typeof stack.preview === "string" && stack.preview.trim() && Array.isArray(stack.ui_paths) && !stack.ui_paths.length)
    problems.push(`stack.preview: screenshots are taken of changes to stack.ui_paths, and it is empty; name the files that change what users see`)
  // The tags the pipeline makes must be among the ones it reads back, or it would make the same one every round.
  if (isMap(release) && release.tag === true && typeof release.track === "string" && release.track && typeof release.prefix === "string" && !globMatch(release.track, `${release.prefix}1.2.3`))
    problems.push(`release.track: "${release.track}" does not match the tags the pipeline makes ("${release.prefix}1.2.3"); change it, or leave it "" to follow release.prefix`)
  if (isMap(agents) && isMap(models))
    for (const role of ["executor", "reviewer"])
      if (typeof agents[role] === "string" && agents[role] !== "claude" && /^claude-/i.test(String(models[role] || "")))
        problems.push(`models.${role}: "${models[role]}" is a Claude model, and agents.${role} is ${agents[role]}; name one of its models, or "" for its default`)
  // A chain is judged by its first link: the ones after it only stand in while that one cannot be used.
  const firstReviewer = isMap(agents) && Array.isArray(agents.reviewer) ? (isMap(agents.reviewer[0]) ? agents.reviewer[0].cli : undefined) : agents?.reviewer
  // A branch on both prefixes would be the pipeline's own and a stranger's at once.
  for (const key of ["shadow", "agent_branches"])
    if (isMap(review) && Array.isArray(review[key]) && typeof c.branch_prefix === "string")
      for (const s of review[key]) if (typeof s === "string" && s && (s.startsWith(c.branch_prefix) || c.branch_prefix.startsWith(s))) problems.push(`review.${key}: "${s}" and branch_prefix "${c.branch_prefix}" cover the same branches`)
  if (isMap(review) && review.independent === true && isMap(agents) && agents.executor === firstReviewer)
    problems.push(`review.independent: the executor and the reviewer are both ${agents.executor}; set agents.reviewer to another CLI, or independent to false`)
  if (isMap(agents) && Array.isArray(agents.reviewer) && c.answers?.agent === true && !agents.reviewer.some((e) => isMap(e) && e.cli !== undefined))
    problems.push(`answers.agent: reading answers needs an agent CLI, and every reviewer in agents.reviewer is a command; add a cli to the chain, or set answers.agent to false`)
  if (isMap(agents) && Array.isArray(agents.reviewer) && filled(labels?.ask) && !agents.reviewer.some((e) => isMap(e) && e.cli !== undefined))
    problems.push(`labels.ask: answering questions needs an agent CLI, and every reviewer in agents.reviewer is a command; add a cli to the chain, or set labels.ask to ""`)
  if (isMap(agents) && Array.isArray(agents.reviewer) && filled(labels?.feature) && !agents.reviewer.some((e) => isMap(e) && e.cli !== undefined))
    problems.push(`labels.feature: drafting a spec needs an agent CLI, and every reviewer in agents.reviewer is a command; add a cli to the chain, or set labels.feature to ""`)
  if (isMap(agents) && Array.isArray(agents.reviewer) && isMap(models) && filled(models.reviewer))
    problems.push(`models.reviewer: agents.reviewer is a chain; give each of its reviewers its own model and leave this ""`)
  // models.strict: every expected model is named, and the first reviewer is not expected to run
  // the writer's (a later one may, standing in: then an owner releases what it reviewed).
  if (isMap(models) && models.strict === true && isMap(agents) && !reviewerProblem(agents.reviewer, AGENT_CLIS)) {
    const aliases = aliasesProblem(models.aliases) ? {} : models.aliases
    if (!filled(models.executor)) problems.push(`models.executor: models.strict needs the model the executor runs; name it, or set strict to false`)
    if (!Array.isArray(agents.reviewer) && !filled(models.reviewer)) problems.push(`models.reviewer: models.strict needs the model the reviewer runs; name it, or set strict to false`)
    const chain = reviewerChain(c)
    if (Array.isArray(agents.reviewer))
      chain.forEach((l, i) => {
        if (!filled(l.model)) problems.push(`agents.reviewer: entry ${i + 1} (${l.name}) names no model; models.strict needs the model each reviewer runs`)
      })
    const first = chain[0]
    if (filled(models.executor) && filled(first.model) && modelId(first.model, aliases) === modelId(models.executor, aliases))
      problems.push(`models.strict: the first reviewer (${first.name}) is expected to run ${first.model}, the executor's model (${models.executor}); name another model for it, or set strict to false`)
  }
  // The first run plus every allowed rework must fit in the per-issue run limit. The source
  // pipeline once raised the rework cap without the run cap: the executor refused its last
  // reworks at startup, left no trace on the PR, and was dispatched again on every tick.
  if (isMap(limits) && Number.isInteger(limits.max_rework) && Number.isInteger(limits.issue_max_runs) && limits.issue_max_runs < limits.max_rework + 1)
    problems.push(`limits.issue_max_runs: must be at least max_rework + 1 (${limits.max_rework + 1}), or the last reworks can never run`)
  if (isMap(labels)) {
    const names = ["work", "ask", "feature", "decide", "approved", "redo", "followup", "board", "verify", "released", "release_minor", "release_major"]
    const seen = new Map()
    for (const k of names) {
      if (!filled(labels[k])) continue
      if (seen.has(labels[k])) problems.push(`labels.${k}: "${labels[k]}" is already used by labels.${seen.get(labels[k])}`)
      else seen.set(labels[k], k)
    }
    // A second work label that is also, say, the label of decision items would hand those to the executor.
    for (const l of Array.isArray(labels.work_also) ? labels.work_also : [])
      if (filled(l) && seen.has(l) && seen.get(l) !== "work") problems.push(`labels.work_also: "${l}" is already used by labels.${seen.get(l)}`)
  }
  // authorize.work: with nobody whose label counts every issue would wait for ever, and a list of
  // people without strict would read as a limit that is not there.
  const work = isMap(c.authorize) && isMap(c.authorize.work) ? c.authorize.work : null
  if (work?.strict === true && Array.isArray(c.owners) && !c.owners.length)
    problems.push(`authorize.work.strict: only a label put on by an owner (or by authorize.work.people) counts, and owners is empty; name the owners`)
  if (work?.strict === false && Array.isArray(work.people) && work.people.length)
    problems.push(`authorize.work.people: anyone's work label counts while authorize.work.strict is false; set it to true, or leave the list empty`)
  // authorize.ask: the same two mistakes for questions, which are off while labels.ask is "".
  const ask = isMap(c.authorize) && isMap(c.authorize.ask) ? c.authorize.ask : null
  const asking = isMap(labels) && filled(labels.ask)
  if (asking && Array.isArray(c.owners) && !c.owners.length)
    problems.push(`labels.ask: only a label put on by an owner (or by authorize.ask.people) counts, and owners is empty; name the owners`)
  if (!asking && Array.isArray(ask?.people) && ask.people.length)
    problems.push(`authorize.ask.people: nobody's question is answered while labels.ask is not set; set it, or leave the list empty`)
  // authorize.feature: the same for feature requests, which are off while labels.feature is "".
  const feature = isMap(c.authorize) && isMap(c.authorize.feature) ? c.authorize.feature : null
  const drafting = isMap(labels) && filled(labels.feature)
  if (drafting && Array.isArray(c.owners) && !c.owners.length)
    problems.push(`labels.feature: only a label put on by an owner (or by authorize.feature.people) counts, and owners is empty; name the owners`)
  if (!drafting && Array.isArray(feature?.people) && feature.people.length)
    problems.push(`authorize.feature.people: no spec is drafted while labels.feature is not set; set it, or leave the list empty`)
}

// The preset the user's file asks for (null if none), so the caller knows which preset file to read.
export function presetOf(text) {
  const doc = parseYaml(text)
  const name = isMap(doc) ? doc.preset : null
  if (name === null || name === undefined) return null
  if (typeof name !== "string" || !PRESET_NAME.test(name)) throw new Error(`preset: ${SCHEMA.preset(name)}`)
  return name
}

// text: the user's `.coteam/pipeline.yml`; presetText: the text of the preset it names (see presetOf), if any.
export function loadConfig(text, presetText = null) {
  const problems = []
  const user = parseDoc(text, "pipeline.yml", problems)
  unknownKeys(user, SCHEMA, "", "pipeline.yml", problems)
  let preset = {}
  if (filled(user.preset)) {
    if (presetText === null || presetText === undefined) problems.push(`preset: "${user.preset}" was not found`)
    else {
      preset = parseDoc(presetText, `preset ${user.preset}`, problems)
      unknownKeys(preset, SCHEMA, "", `preset ${user.preset}`, problems)
      if (Object.hasOwn(preset, "preset")) problems.push(`preset ${user.preset}: a preset cannot name another preset`)
      delete preset.preset
    }
  }
  const config = merge(merge(DEFAULTS, preset), user)
  // A preset names models for the CLI it was written for. When the user's file moves a role to
  // another CLI without naming a model for it, that model is not carried over.
  for (const role of ["executor", "reviewer"]) {
    const moved = isMap(user.agents) && Object.hasOwn(user.agents, role) && user.agents[role] !== (preset.agents?.[role] ?? DEFAULTS.agents[role])
    const named = isMap(user.models) && Object.hasOwn(user.models, role)
    if (moved && !named && isMap(config.models)) config.models[role] = ""
  }
  validate(config, SCHEMA, "", problems)
  crossChecks(config, problems)
  if (problems.length) {
    const e = new Error(`Invalid pipeline config (${problems.length} problem${problems.length === 1 ? "" : "s"}):\n${problems.map((p) => `  - ${p}`).join("\n")}`)
    e.problems = problems
    throw e
  }
  // Every text written from here on is in the config's language (cli/core/text.mjs).
  useLocale(config.language)
  return config
}
