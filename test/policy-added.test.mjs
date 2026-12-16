import assert from "node:assert/strict"
import { test } from "node:test"
import { loadConfig } from "../cli/core/config.mjs"
import { classifyPaths, forbiddenHits, nameStatus, pathLevel, withPatches } from "../cli/core/policy.mjs"

const problemsOf = (text) => {
  try {
    loadConfig(text)
  } catch (e) {
    return e.problems
  }
  return []
}

// The product's rule for a new page (cowork-codeg .cowork/autopilot/policy.yml): a hint that a
// new page wants a person to look at it; editing an existing page is not raised by it.
const newPage = { paths: ["src/app/**/page.tsx"], when: "added", why: "a new page" }
const PAGE = "src/app/home/page.tsx"

test("config: a rule may say when: added instead of diff_matches, or both", () => {
  assert.deepEqual(problemsOf(`risk:\n  level1:\n    - paths: ["src/app/**/page.tsx"]\n      when: added\n      why: a new page\n`), [])
  assert.deepEqual(problemsOf(`risk:\n  level3:\n    - paths: ["src/core.rs"]\n      when: added\n      diff_matches: token\n`), [])
})

test("config: a when other than added is an error, and a rule needs when or diff_matches", () => {
  const unknown = problemsOf(`risk:\n  level1:\n    - paths: ["src/**"]\n      when: modified\n`)
  assert.equal(unknown.length, 1)
  assert.match(unknown[0], /when must be "added"/)
  const bare = problemsOf(`risk:\n  level1:\n    - paths: ["src/**"]\n`)
  assert.equal(bare.length, 1)
  assert.match(bare[0], /diff_matches or when/)
})

test("when: added raises a file the change adds, not one it modifies, deletes or retypes", () => {
  const risk = { level1: [newPage] }
  const levels = ["A", "M", "D", "T"].map((status) => pathLevel(risk, [{ path: PAGE, status }]))
  assert.deepEqual(levels, [1, 0, 0, 0])
  assert.equal(classifyPaths(risk, [{ path: PAGE, status: "A" }])[0].match, "a new page")
})

test("when: added with no status known counts as a hit: missing information never lowers a level", () => {
  assert.equal(pathLevel({ level1: [newPage] }, [PAGE]), 1)
  assert.equal(pathLevel({ level1: [newPage] }, [{ path: PAGE }]), 1)
})

test("when and diff_matches together: both must hold; an added file whose diff is not known is a hit", () => {
  const rule = { paths: ["src/core.rs"], when: "added", diff_matches: "token", why: "a new file with tokens" }
  const risk = { level3: [rule] }
  const at = (status, patch) => pathLevel(risk, [{ path: "src/core.rs", status, patch }])
  assert.equal(at("A", "+fn check_token()"), 3)
  assert.equal(at("A", "+fn layout()"), 0)
  assert.equal(at("A", null), 3)
  assert.equal(at("M", "+fn check_token()"), 0)
})

test("withPatches keeps what it is given: the status survives the patch being added", () => {
  const risk = { level3: [{ paths: ["src/core.rs"], when: "added", diff_matches: "token" }] }
  const out = withPatches(risk, [{ path: "src/core.rs", status: "A" }, { path: "src/x.js", status: "M" }], () => "+token")
  assert.deepEqual(out, [{ path: "src/core.rs", status: "A", patch: "+token" }, { path: "src/x.js", status: "M" }])
  // plain paths still work: they become { path, patch } when a rule needs the diff
  assert.deepEqual(withPatches(risk, ["src/core.rs"], () => "+token"), [{ path: "src/core.rs", patch: "+token" }])
})

test("nameStatus reads git diff --name-status -z: one entry per file, renames as the old path deleted and the new one added", () => {
  assert.deepEqual(nameStatus("A\0src/a.js\0M\0src/b.js\0D\0old.js\0T\0link\0"), [
    { status: "A", path: "src/a.js" },
    { status: "M", path: "src/b.js" },
    { status: "D", path: "old.js" },
    { status: "T", path: "link" },
  ])
  assert.deepEqual(nameStatus("R087\0docs/old.md\0src/app/new/page.tsx\0"), [
    { status: "D", path: "docs/old.md" },
    { status: "A", path: "src/app/new/page.tsx" },
  ])
  assert.deepEqual(nameStatus("C100\0a.js\0b.js\0"), [{ status: "A", path: "b.js" }])
  assert.deepEqual(nameStatus(""), [])
})

test("nameStatus refuses a record it cannot read whole, instead of dropping a file", () => {
  assert.throws(() => nameStatus("A\0src/a.js\0M\0"), /name-status/)
  assert.throws(() => nameStatus("src/a.js\0src/b.js\0"), /name-status/)
  assert.throws(() => nameStatus("R100\0only-old.md\0"), /name-status/)
})

test("the two hard limits hold for added files; only an allowed new journal entry is an exception, an edited one is not", () => {
  const risk = { forbidden: [".cowork/**"], forbidden_except_new: [".cowork/journal/????-??-??-*.md", ".github/**", ".coteam/**"], level1: [newPage] }
  const files = nameStatus(
    "A\0.github/workflows/new.yml\0A\0.coteam/pipeline.yml\0A\0.cowork/journal/2026-12-16-note.md\0M\0.cowork/journal/2026-12-01-old.md\0A\0src/app/x/page.tsx\0",
  )
  assert.deepEqual(forbiddenHits(risk, files), [".github/workflows/new.yml", ".coteam/pipeline.yml", ".cowork/journal/2026-12-01-old.md"])
  assert.equal(pathLevel(risk, files), 1)
})
