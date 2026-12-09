// A reviewer that is a command of the team's own (agents.reviewer: [{ command: ... }]): a
// program the engine has no adapter for, say a wrapper around another vendor's agent that is
// logged in on a machine of the team's. cli/io/agent.mjs runs it like an agent CLI.
//
// What the command is given:
//   - the prompt on stdin;
//   - one more argument after its own: the path of a file with the JSON schema of the answer;
//   - the checkout of the change as its working directory (the merge commit, to read);
//   - an ordinary shell environment: no token of the code host, no pipeline variable, and no
//     model credential of an agent CLI. It uses whatever login the machine has for it.
// What it must do:
//   - print the answer, one JSON object that fits the schema, as the last line of stdout
//     that is a JSON object (lines before it are ignored). The object may carry "_usage":
//     { model, turns, usd } to say what it ran on and what it cost;
//   - exit 0. Exit 75 (EX_TEMPFAIL) says "I cannot be used right now" (not logged in, out of
//     quota), with the reason on the last line of stderr.
// The engine treats the answer like any reviewer's: as untrusted text that is validated
// before anything is written.
import { isAbsolute, relative, resolve } from "node:path"
import { parseLines } from "./agent.mjs"

export const TEMPFAIL = 75
// Nothing matches: a command gets no CLI's credential.
const NO_ENV = /^$/

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const lastLine = (text) => String(text || "").trim().split("\n").pop().replace(/\s+/g, " ").trim().slice(0, 200)

// "program arg arg" -> { bin, args }. A relative program is a file of the repository (as
// checked out from the base branch in `baseDir`) and must stay inside it; an absolute one is
// a program of the machine. No shell reads the line: no quoting, no variables.
export function commandOf(command, baseDir, what = "the reviewer's command") {
  const [program, ...args] = String(command || "").trim().split(/\s+/)
  if (!program) throw new Error(`${what} is empty`)
  if (isAbsolute(program)) return { bin: program, args }
  const bin = resolve(baseDir, program)
  const rel = relative(resolve(baseDir), bin)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${what} ${JSON.stringify(program)} is outside the repository`)
  return { bin, args }
}

// stdout of the command -> { output, usage }; output null when there is no JSON object.
export function commandResult(raw, { rc = 0, stderr = "", model = "" } = {}) {
  const objects = parseLines(raw).filter(isMap)
  let whole = null
  if (!objects.length) {
    try {
      const v = JSON.parse(String(raw || "").trim())
      if (isMap(v)) whole = v
    } catch {
      // not one JSON document either
    }
  }
  const answer = objects.length ? objects[objects.length - 1] : whole
  const { _usage: u, ...output } = answer || {}
  const usage = {
    turns: Number.isFinite(Number(u?.turns)) && Number(u?.turns) > 0 ? Math.floor(Number(u.turns)) : answer ? 1 : 0,
    usd: Number.isFinite(Number(u?.usd)) && Number(u?.usd) > 0 ? Number(u.usd) : 0,
    models: [typeof u?.model === "string" && u.model.trim() ? u.model.trim().slice(0, 80) : model].filter(Boolean),
  }
  const code = Number(rc)
  if (code === TEMPFAIL) return { ok: false, output: null, usage: { ...usage, turns: 0, unavailable: "command" }, note: `cannot be used right now (exit ${TEMPFAIL}): ${lastLine(stderr) || "no reason given"}` }
  if (code === 127) return { ok: false, output: null, usage: { ...usage, turns: 0, unavailable: "not_started" }, note: `could not be started: ${lastLine(stderr)}` }
  const has = Boolean(answer && Object.keys(output).length)
  const ok = has && code === 0
  let note = has ? `answered${code === 0 ? "" : ` (exit ${code})`}` : `no JSON answer (exit ${code})${lastLine(stderr) ? `: ${lastLine(stderr)}` : ""}`
  if (code === 124) note += "; stopped at the time limit"
  // An answer with a failing exit code is not one: the command said it failed.
  return { ok, output: ok ? output : null, usage: ok ? usage : { ...usage, turns: 0 }, note }
}

// The adapter for cli/io/agent.mjs. name: what the link is called; args: the command's own.
export const commandAdapter = (name, args = []) => ({
  name,
  bin: "",
  keepEnv: NO_ENV,
  fixedEnv: {},
  scratch: [],
  hasCredential: () => true,
  prepare: ({ files, schema }) => (schema ? { [files.schema]: typeof schema === "string" ? schema : JSON.stringify(schema) } : {}),
  args: ({ files }) => [...args, files.schema],
  result: (raw, { rc, stderr, model }) => commandResult(raw, { rc, stderr, model }),
})
