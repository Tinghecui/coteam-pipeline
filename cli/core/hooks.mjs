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
export const HOOKS = ["review_extra", "resolve_conflict"]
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
