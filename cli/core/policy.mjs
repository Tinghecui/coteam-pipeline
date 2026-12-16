// Risk by path (and, for a rule that says so, by what the diff of the file touches). Rules come from `config.risk`: `forbidden` (the executor may not touch
// these at all) and `level3` / `level2` / `level1` (how much human attention a change
// needs). The two are separate questions: "an agent must not edit this" is not the same as
// "this is risky", and a path may be in both lists.
//
// `files` everywhere is a list of repo-relative paths (strings, or objects with `path`, and
// `status` "A" for a file the change adds, `patch` for its diff when a rule needs it).
// For a rename pass both the old and the new path: moving a file out of a guarded
// directory touches that directory.

// Path glob -> RegExp. `*` stays inside one directory, `**` crosses any number of them
// (`**/` may also be zero directories, so `**/x` matches `x` at the root), `?` is one
// character other than `/`.
export function globRe(glob) {
  let re = ""
  const g = String(glob)
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === "*" && g[i + 1] === "*") {
      const slash = g[i + 2] === "/"
      re += slash ? "(?:.*/)?" : ".*"
      i += slash ? 2 : 1
    } else if (c === "*") re += "[^/]*"
    else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${re}$`)
}

// Forbidden whatever the config says: with these editable, an agent could rewrite the
// workflows that run it or the rules that judge it. A user's own `risk.forbidden` adds to
// this list and cannot shrink it.
export const ALWAYS_FORBIDDEN = [".github/**", ".coteam/**"]

// `git diff --name-status -z` -> [{ status, path }], status A, M, D or T. A rename (R) is the
// old path deleted and the new one added, a copy (C) the new one added. A record that cannot
// be read whole is an error: a file dropped here would escape every rule.
export function nameStatus(z) {
  const parts = String(z || "").split("\0")
  if (parts.at(-1) === "") parts.pop()
  const out = []
  for (let i = 0; i < parts.length; ) {
    const code = parts[i]
    const status = /^[ACDMRT]\d*$/.test(code) ? code[0] : null
    const paths = status === "R" || status === "C" ? 2 : 1
    if (!status || i + paths >= parts.length || parts.slice(i + 1, i + 1 + paths).some((p) => !p)) throw new Error(`git diff --name-status: cannot read the record at "${String(code).slice(0, 80)}"`)
    if (status === "R") out.push({ status: "D", path: parts[i + 1] }, { status: "A", path: parts[i + 2] })
    else if (status === "C") out.push({ status: "A", path: parts[i + 2] })
    else out.push({ status, path: parts[i + 1] })
    i += 1 + paths
  }
  return out
}

const pathOf = (f) => String((f && typeof f === "object" ? f.path : f) ?? "").replace(/^\.\//, "")
const firstMatch = (globs, path) => (globs || []).find((g) => globRe(g).test(path)) ?? null

// An entry of risk.level1/2/3: a glob, or { paths, diff_matches, when, why } for a rule that
// holds only for some changes of a file. diff_matches is a regular expression (case-insensitive)
// tested against the file's diff: every hunk, with its @@ line (which names the function or
// block it is in), its context and the lines added and removed. when: "added" holds only for a
// file the change adds. With both, both must hold. What is not known counts as a hit: a file
// whose diff could not be read, or whose status was not given.
const ruleOf = (e) =>
  typeof e === "string"
    ? { globs: [e], re: null, added: false, label: e }
    : {
        globs: e?.paths || [],
        re: e?.diff_matches === undefined ? null : new RegExp(String(e.diff_matches), "i"),
        added: e?.when === "added",
        label: e?.why || `${(e?.paths || []).join(", ")}${e?.when ? ` (${e.when})` : ""}${e?.diff_matches === undefined ? "" : ` ~ /${e.diff_matches}/`}`,
      }
const ruleHits = (rule, path, patch, status) =>
  rule.globs.some((g) => globRe(g).test(path)) &&
  (!rule.added || status === undefined || status === "A") &&
  (!rule.re || typeof patch !== "string" || rule.re.test(patch))

// Does any rule of the levels look at the diff of this path? The callers fetch the diff of
// those files only (withPatches).
export const needsDiff = (risk, path) =>
  [3, 2, 1].some((n) => ((risk || {})[`level${n}`] || []).some((e) => typeof e !== "string" && e?.diff_matches !== undefined && ruleOf(e).globs.some((g) => globRe(g).test(pathOf(path)))))

// files -> the same, with the patch added for the files a diff rule looks at (a path becomes
// { path, patch }; an object keeps its status). diffOf(path) -> the diff text, or null when it
// cannot be had (the rule then counts as a hit).
const patched = (f, patch) => Object.assign(f && typeof f === "object" ? { ...f } : {}, { path: pathOf(f), patch })
export const withPatches = (risk, files, diffOf) => (files || []).map((f) => (needsDiff(risk, f) ? patched(f, diffOf(pathOf(f))) : f))

// One entry per file: { path, level, forbidden, match }. `level` is the highest level whose
// list matches (0 when none does); `match` is the rule that set it, for the review comment
// (the glob, or a diff rule's `why`).
export function classifyPaths(risk, files) {
  const r = risk || {}
  return (files || []).map((f) => {
    const path = pathOf(f)
    const patch = f && typeof f === "object" ? f.patch : undefined
    const status = f && typeof f === "object" ? f.status : undefined
    let level = 0
    let match = null
    for (const n of [3, 2, 1]) {
      const hit = (r[`level${n}`] || []).map(ruleOf).find((rule) => ruleHits(rule, path, patch, status))
      if (hit) {
        level = n
        match = hit.label
        break
      }
    }
    // A file the change adds (status "A") under risk.forbidden_except_new is allowed, say a new
    // entry in a directory of design notes. Never under ALWAYS_FORBIDDEN: a new workflow file
    // is as powerful as an edited one.
    const added = f && typeof f === "object" && f.status === "A"
    const always = firstMatch(ALWAYS_FORBIDDEN, path) !== null
    const listed = firstMatch(r.forbidden, path) !== null && !(added && firstMatch(r.forbidden_except_new, path) !== null)
    return { path, level, forbidden: always || listed, match }
  })
}

// Paths the executor was not allowed to touch. Any hit discards the whole change before it is pushed.
export function forbiddenHits(risk, files) {
  return classifyPaths(risk, files)
    .filter((f) => f.forbidden)
    .map((f) => f.path)
}

// The level of a whole change by path alone: the highest level of any file, 0..3.
// The reviewer may raise it, never lower it (see reviewDecision).
export function pathLevel(risk, files) {
  return classifyPaths(risk, files).reduce((m, f) => Math.max(m, f.level), 0)
}
