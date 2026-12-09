// The hooks of a round (cli/core/hooks.mjs: round_before, round_after). They run in jobs of
// their own next to the dispatcher's, without the bot's key: the dispatcher holds that key and
// runs no code of the repository, so the repository's code runs here and only data crosses.
//
//   deps: { config, repo, cwd, env, hook(name, command, input) -> { answer } | { error }, write(text), log }
import { parseRound, roundOutput } from "../core/hooks.mjs"

// -> the line the dispatcher is handed (also written with deps.write)
export function before(deps) {
  const command = String(deps.config?.hooks?.round_before || "").trim()
  let result = null
  if (command) {
    try {
      result = deps.hook("round_before", command, { hook: "round_before", repo: deps.repo })
    } catch (e) {
      result = { error: String(e?.message || e) }
    }
  }
  const text = roundOutput(result)
  const read = parseRound(text)
  if (read?.error) deps.log(`round_before: ${read.error}`)
  else if (command) deps.log(`round_before: ${read.hold.length} held, ${read.fail.length} failed outside, ${read.answers.length} answer(s)`)
  else deps.log("round_before: no hook configured")
  deps.write(text)
  return { ok: true, text }
}

// summary: what the dispatcher wrote for this hook (roundSummary), as text.
// A hook that fails is said and nothing else: the round it is told about is over.
export function after(deps, summary) {
  const command = String(deps.config?.hooks?.round_after || "").trim()
  if (!command) {
    deps.log("round_after: no hook configured")
    return { ok: true }
  }
  let round = null
  try {
    round = JSON.parse(String(summary || ""))
  } catch {
    // below
  }
  if (!round || typeof round !== "object" || Array.isArray(round)) {
    deps.log("round_after: nothing to tell the hook")
    return { ok: true }
  }
  let result
  try {
    result = deps.hook("round_after", command, { hook: "round_after", repo: deps.repo, round }, { needsAnswer: false })
  } catch (e) {
    result = { error: String(e?.message || e) }
  }
  if (result.error) {
    deps.log(`round_after: ${result.error}`)
    return { ok: true, warning: result.error }
  }
  deps.log("round_after: told")
  return { ok: true }
}
