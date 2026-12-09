// Hooks: a command of the repository's own that the engine runs at a fixed moment, with a
// JSON document on stdin and a JSON answer on stdout. What a hook can do is decided here, hook
// by hook, and none of them can make the pipeline less strict: a hook that is wrong or broken
// makes things slower or stricter, never looser.
//
// A hook's command is written like a reviewer's command (cli/io/command.mjs): a program and
// its arguments, no shell. A relative program is a file of the repository as it is on the
// base branch, so a pull request cannot change the hook that judges it.
//
//   review_extra   after the reviewer answered, in the reviewer's job (no key of the bot).
//                  stdin:  { hook, pr, issue, base_sha, merge_sha, review: { verdict, level, problems, summary } }
//                  cwd:    the checkout of the change (the merge commit; HEAD^1 is the base)
//                  stdout: { level?: 0..3, why?: "...", problems?: [{ where, what }] }
//                  A higher level is taken (a lower one is not); problems turn an approval
//                  into a rejection, sent back to the executor like the reviewer's own.
//                  A hook that fails (exit code, no JSON, time) fails the review: it is tried again.
//
//   resolve_conflict  in the executor's job, when a pull request conflicts with the base and
//                  before the agent is asked (cli/roles/fix.mjs).
//                  stdin:  { hook, pr, base_sha, head_sha, files: [the conflicted paths] }
//                  cwd:    the checkout with the merge stopped, conflict markers in the files
//                  stdout: {} (the answer is the files: one left without markers is resolved)
//                  All resolved and nothing else wrong with the head: no agent runs. A hook
//                  that fails or leaves markers: the agent resolves, as without the hook.
//
// The two hooks of a round do not run next to an agent but next to the dispatcher, which
// holds the bot's key and therefore runs no code of the repository. They run in jobs of
// their own, without that key (the reusable tick workflow, input `round_hooks`), and what
// they say reaches the dispatcher as data, checked field by field (roundData, parseRound).
//
//   round_before   before the dispatcher looks at the repository (cli/roles/round.mjs).
//                  stdin:  { hook, repo }
//                  cwd:    the checkout of the default branch
//                  stdout: { hold?:    [{ pr, why }],
//                            fail?:    [{ pr, sha, name, why }],
//                            answers?: [{ item, key, by, at, text? }] }
//                  hold: the pull request is not merged (and not brought up to date) this
//                    round, whatever else is true of it. Said again every round it holds.
//                  fail: something outside GitHub failed for that very commit. The dispatcher
//                    writes it as a failed commit status "hook/<name>", and from there it is a
//                    failed check like any other: back to the executor.
//                  answers: an owner's choice on a decision item, read from somewhere else
//                    (a board, a chat). `by` must be an owner and `at` later than the question,
//                    as with a comment; an answer on the item itself comes first.
//                  A hook that fails: nothing is merged in that round.
//
//   round_after    after a round that did something.
//                  stdin:  { hook, repo, round: { mode, done, failed, planned } } (roundSummary)
//                  stdout: ignored. A hook that fails is a warning in the log, nothing more.
export const HOOKS = ["review_extra", "resolve_conflict", "round_before", "round_after"]
export const HOOK_MS = 5 * 60000
// The kind a hook's problem carries in the review comment and the mark.
export const HOOK_KIND = "project"
const MAX_PROBLEMS = 10

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const line = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max)

// A config value of hooks.<name>: "" (none) or a command line.
export const hookProblem = (v) => (typeof v === "string" && !/[\n\r\0]/.test(v) && v.length <= 400 ? "" : "must be a command line (a program of the repository or an absolute path, and its arguments)")

// What the hook printed -> its answer: the last line that is a JSON object, or the whole
// output when that is one. null: no answer.
export function hookAnswer(stdout) {
  const text = String(stdout || "").trim()
  for (const l of text.split("\n").reverse()) {
    if (!l.trim().startsWith("{")) continue
    try {
      const v = JSON.parse(l)
      if (isMap(v)) return v
    } catch {
      // not this line
    }
  }
  try {
    const v = JSON.parse(text)
    return isMap(v) ? v : null
  } catch {
    return null
  }
}

// run: what the process gave ({ rc, stdout, stderr }). -> { answer } or { error }.
export function hookResult(name, run) {
  const rc = Number(run?.rc)
  const last = line(String(run?.stderr || "").trim().split("\n").pop(), 200)
  if (rc === 124) return { error: `the ${name} hook did not finish in ${HOOK_MS / 60000} minutes` }
  if (rc !== 0) return { error: `the ${name} hook failed (exit ${Number.isFinite(rc) ? rc : "?"})${last ? `: ${last}` : ""}` }
  const answer = hookAnswer(run.stdout)
  return answer ? { answer } : { error: `the ${name} hook printed no JSON answer` }
}

// The reviewer's output with a review_extra answer worked in. Only ever stricter.
// -> { out, notes: [what changed, for the log] }
export function applyReviewExtra(out, answer) {
  if (!isMap(out) || !isMap(answer)) return { out, notes: [] }
  const notes = []
  let next = { ...out }
  const n = answer.level
  const had = Number.isInteger(out.level) ? out.level : 3
  if (Number.isInteger(n) && n > had && n <= 3) {
    const why = line(answer.why, 300)
    next.level = n
    next.followups = [...(Array.isArray(out.followups) ? out.followups : []), { kind: "other", what: `review_extra: level raised from ${had} to ${n}${why ? `: ${why}` : ""}` }]
    notes.push(`level ${had} -> ${n}`)
  }
  const problems = (Array.isArray(answer.problems) ? answer.problems : [])
    .filter(isMap)
    .map((p) => ({ kind: HOOK_KIND, where: line(p.where, 300), what: line(p.what, 1000) }))
    .filter((p) => p.what)
    .slice(0, MAX_PROBLEMS)
  if (problems.length) {
    if (next.verdict === "needs_human") {
      // A person is asked already; what the hook found is put next to the question.
      next.followups = [...(Array.isArray(next.followups) ? next.followups : []), ...problems.map((p) => ({ kind: "other", what: `review_extra: ${p.where ? `${p.where}: ` : ""}${p.what}` }))]
    } else {
      next = { ...next, verdict: "reject", problems: [...(Array.isArray(next.problems) ? next.problems : []), ...problems] }
      // A rejection asks nobody anything.
      delete next.ask
      delete next.options
      delete next.recommend
    }
    notes.push(`${problems.length} problem(s)`)
  }
  return { out: next, notes }
}

// ---------- the hooks of a round ----------

const ROUND_MAX = { hold: 100, fail: 30, answers: 30 }
// What a job may hand to the next one as an output, with room to spare.
const ROUND_BYTES = 200000
const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : 0)
const SHA = /^[0-9a-f]{7,64}$/
// The name of an outside check, as it appears in the status "hook/<name>".
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/

// A round_before answer, reduced to what the dispatcher understands. Anything that does not
// fit is dropped, entry by entry.
export function roundData(answer) {
  const list = (v, max) => (Array.isArray(v) ? v.filter(isMap).slice(0, max) : [])
  const a = isMap(answer) ? answer : {}
  return {
    hold: list(a.hold, ROUND_MAX.hold)
      .map((h) => ({ pr: posInt(h.pr), why: line(h.why, 200) }))
      .filter((h) => h.pr && h.why),
    fail: list(a.fail, ROUND_MAX.fail)
      .map((f) => ({ pr: posInt(f.pr), sha: String(f.sha || "").toLowerCase(), name: String(f.name || ""), why: line(f.why, 140) }))
      .filter((f) => f.pr && SHA.test(f.sha) && CHECK_NAME.test(f.name) && f.why),
    answers: list(a.answers, ROUND_MAX.answers)
      .map((x) => ({ item: posInt(x.item), key: String(x.key || "").trim().toUpperCase(), by: String(x.by || "").replace(/^@/, "").trim(), at: Number.isFinite(Date.parse(x.at)) ? new Date(x.at).toISOString() : "", text: line(x.text, 600) }))
      .filter((x) => x.item && /^[A-Z]$/.test(x.key) && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(x.by) && x.at),
  }
}

// What the round_before job writes for the dispatcher: one line of JSON.
//   result: hookResult() of the hook, or null when no hook is configured
export function roundOutput(result) {
  if (!result) return JSON.stringify({ ok: true })
  if (result.error) return JSON.stringify({ error: line(result.error, 300) })
  const text = JSON.stringify({ ok: true, ...roundData(result.answer) })
  return text.length > ROUND_BYTES ? JSON.stringify({ error: "the round_before hook said more than the dispatcher takes" }) : text
}

// What the dispatcher was handed (PIPELINE_ROUND), read as data.
//   expected: the workflow ran the hooks' job (PIPELINE_ROUND_HOOKS). Nothing arriving then
//   is an error, not "no hook": the job died, or its output was withheld.
// -> null (no hooks in use) | { error } | { hold, fail, answers }
export function parseRound(text, { expected = false } = {}) {
  const raw = String(text || "").trim()
  if (!raw) return expected ? { error: "the job of the round_before hook handed nothing over" } : null
  let v = null
  try {
    v = JSON.parse(raw)
  } catch {
    // below
  }
  if (!isMap(v)) return { error: "what the round_before job handed over is not JSON" }
  if (typeof v.error === "string" && v.error) return { error: line(v.error, 300) }
  if (v.ok !== true) return { error: "what the round_before job handed over is not its answer" }
  return roundData(v)
}

// What a round_after hook is told. `planned` is what the round set out to do; `done` and
// `failed` say, in the words of the log, what came of it (in "record" mode merges and
// defaults are planned and not done).
export function roundSummary(plan, { mode = "", done = [], failures = [] } = {}) {
  const pick = (list, keys) => (plan?.[list] || []).slice(0, 100).map((e) => Object.fromEntries(keys.filter((k) => e[k] !== undefined && e[k] !== null).map((k) => [k, e[k]])))
  const summary = {
    mode,
    done: done.slice(0, 200).map((d) => line(d, 300)),
    failed: failures.slice(0, 50).map((f) => line(`${f.what}: ${f.error}`, 300)),
    planned: {
      merge: pick("merge", ["pr", "issue", "row", "by", "item"]),
      answers: [...pick("applyAnswers", ["item", "key", "by", "how", "effect", "pr", "issue", "text"]), ...pick("applyDefaults", ["item", "key", "how", "effect", "pr", "kept"])],
      items_opened: pick("openItems", ["kind", "cause", "pr", "issue", "title"]),
      items_closed: pick("closeItems", ["item", "why"]),
      waiting: pick("waiting", ["item", "kind", "pr", "issue", "due"]),
      fix: pick("dispatchFix", ["issue", "row"]),
      rework: pick("dispatchRework", ["pr", "issue", "attempt", "why"]),
      review: pick("dispatchReview", ["pr"]),
    },
  }
  const text = JSON.stringify(summary)
  return text.length > ROUND_BYTES ? JSON.stringify({ ...summary, done: [], planned: { ...summary.planned, waiting: [] } }) : text
}
