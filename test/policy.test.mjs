import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyPaths, forbiddenHits, globRe, needsDiff, pathLevel, withPatches } from "../cli/core/policy.mjs"

const risk = {
  forbidden: [".github/**", ".coteam/**", "CLAUDE.md", "**/AGENTS.md"],
  level3: ["**/auth/**", "**/migrations/**", ".github/workflows/release.yml"],
  level2: ["src/billing/**"],
  level1: [".github/**", "src/app/**/page.tsx", "src/billing/README.md"],
}

test("globs: * stays in one directory, ** crosses any number (including none), ? is one character", () => {
  assert.ok(globRe("src/app/**/page.tsx").test("src/app/page.tsx"))
  assert.ok(globRe("src/app/**/page.tsx").test("src/app/a/b/page.tsx"))
  assert.ok(!globRe("src/*.ts").test("src/a/b.ts"))
  assert.ok(globRe("src/*.ts").test("src/a.ts"))
  assert.ok(globRe("**/AGENTS.md").test("AGENTS.md"))
  assert.ok(globRe("**/AGENTS.md").test("a/b/AGENTS.md"))
  assert.ok(globRe(".github/**").test(".github/workflows/x.yml"))
  assert.ok(!globRe(".github/**").test(".githubx/a"))
  assert.ok(globRe("notes/????-??-??-*.md").test("notes/2026-11-15-a-b.md"))
  assert.ok(!globRe("notes/????-??-??-*.md").test("notes/x/2026-11-15-a.md"))
  // regex characters in a glob are literal
  assert.ok(!globRe("a.rs").test("aXrs"))
  assert.ok(globRe("a+(b).[c]").test("a+(b).[c]"))
  assert.ok(globRe("**/auth/**").test("auth/x.js"))
  assert.ok(globRe("**/auth/**").test("src/auth/deep/x.js"))
  assert.ok(!globRe("**/auth/**").test("src/author/x.js"))
})

test("a file takes the highest level that matches; no match is level 0", () => {
  const c = classifyPaths(risk, ["src/a.ts", "src/billing/README.md", "src/billing/auth/x.ts", ".github/workflows/release.yml", "src/app/inbox/page.tsx"])
  assert.deepEqual(
    c.map((f) => [f.path, f.level, f.match]),
    [
      ["src/a.ts", 0, null],
      ["src/billing/README.md", 2, "src/billing/**"],
      ["src/billing/auth/x.ts", 3, "**/auth/**"],
      [".github/workflows/release.yml", 3, ".github/workflows/release.yml"],
      ["src/app/inbox/page.tsx", 1, "src/app/**/page.tsx"],
    ],
  )
})

test("pathLevel: the highest file wins; nothing changed or no rules is 0", () => {
  assert.equal(pathLevel(risk, ["src/a.ts", "docs/x.md"]), 0)
  assert.equal(pathLevel(risk, ["src/a.ts", "src/app/x/page.tsx"]), 1)
  assert.equal(pathLevel(risk, ["src/app/x/page.tsx", "src/billing/a.ts"]), 2)
  assert.equal(pathLevel(risk, ["src/billing/a.ts", "db/migrations/001.sql", "src/a.ts"]), 3)
  assert.equal(pathLevel(risk, []), 0)
  assert.equal(pathLevel({}, ["db/migrations/001.sql"]), 0)
  assert.equal(pathLevel({ forbidden: [], level3: [], level2: [], level1: [] }, ["x"]), 0)
})

test("forbidden is a separate question from the level", () => {
  assert.deepEqual(forbiddenHits(risk, ["src/a.ts", ".github/workflows/ci.yml", "CLAUDE.md", "docs/CLAUDE.md", "pkg/AGENTS.md", ".coteam/pipeline.yml"]), [
    ".github/workflows/ci.yml",
    "CLAUDE.md",
    "pkg/AGENTS.md",
    ".coteam/pipeline.yml",
  ])
  assert.deepEqual(forbiddenHits(risk, ["src/auth/login.ts"]), [])
  // forbidden for the executor, yet only level 1 when someone else changes it
  const [ci] = classifyPaths(risk, [".github/workflows/ci.yml"])
  assert.deepEqual([ci.forbidden, ci.level], [true, 1])
  // level 3 without being forbidden: the executor may change it, the PR waits for an owner
  const [auth] = classifyPaths(risk, ["src/auth/login.ts"])
  assert.deepEqual([auth.forbidden, auth.level], [false, 3])
})

test("files may be strings or { path } objects; a leading ./ is ignored", () => {
  assert.deepEqual(forbiddenHits(risk, [{ path: "./.github/x.yml", status: "A" }, "./src/a.ts"]), [".github/x.yml"])
  assert.equal(pathLevel(risk, [{ path: "src/auth/a.ts" }]), 3)
})

test("workflow and pipeline config paths are forbidden even when the config lists nothing", () => {
  assert.deepEqual(forbiddenHits({ forbidden: [] }, [".github/workflows/ci.yml", ".coteam/pipeline.yml", "src/a.js"]), [
    ".github/workflows/ci.yml",
    ".coteam/pipeline.yml",
  ])
})

test("a rule with diff_matches holds a file only when its diff touches what the rule names; an unknown diff is a hit", () => {
  const r = {
    forbidden: [],
    level3: [{ paths: ["src/core.rs"], diff_matches: "token|secret", why: "tokens" }],
    level2: [],
    level1: ["src/**"],
  }
  const tokens = "@@ -10,3 +10,4 @@ fn check_token(t: &str) {\n   let a = 1;\n+  let b = 2;\n"
  const plain = "@@ -90,3 +90,4 @@ fn layout() {\n+  let w = 3;\n"
  assert.deepEqual(classifyPaths(r, [{ path: "src/core.rs", patch: tokens }]).map((f) => [f.level, f.match]), [[3, "tokens"]])
  // the function named on the @@ line counts, in any case
  assert.equal(pathLevel(r, [{ path: "src/core.rs", patch: "@@ -1 +1 @@ fn Redact_SECRET()\n+x\n" }]), 3)
  // elsewhere in the file: the next rule decides
  assert.deepEqual(classifyPaths(r, [{ path: "src/core.rs", patch: plain }]).map((f) => [f.level, f.match]), [[1, "src/**"]])
  // diff not known (a string path, or a diff that could not be read): fail closed
  assert.equal(pathLevel(r, ["src/core.rs"]), 3)
  assert.equal(pathLevel(r, [{ path: "src/core.rs", patch: null }]), 3)
  // another file under the same rule's globs is not looked at
  assert.equal(pathLevel(r, [{ path: "src/other.rs", patch: tokens }]), 1)
  // without why, the rule names itself
  assert.equal(classifyPaths({ level3: [{ paths: ["a"], diff_matches: "x" }] }, [{ path: "a", patch: "x" }])[0].match, "a ~ /x/")
})

test("withPatches: the diff is fetched for the files a diff rule looks at, and only for those", () => {
  const r = { level2: [{ paths: ["db/**"], diff_matches: "drop" }], level1: ["db/seed.sql"] }
  const asked = []
  const diffOf = (p) => (asked.push(p), p === "db/broken.sql" ? null : `+ ${p}`)
  assert.deepEqual(withPatches(r, ["db/a.sql", "src/x.js", "./db/broken.sql"], diffOf), [{ path: "db/a.sql", patch: "+ db/a.sql" }, "src/x.js", { path: "db/broken.sql", patch: null }])
  assert.deepEqual(asked, ["db/a.sql", "db/broken.sql"])
  assert.equal(needsDiff(r, "db/seed.sql"), true)
  assert.equal(needsDiff({ level3: ["db/**"] }, "db/a.sql"), false)
})

test("forbidden_except_new: only an added file under it passes, never under the always-forbidden paths", () => {
  const r = { forbidden: ["docs/journal/**", "CLAUDE.md"], forbidden_except_new: ["docs/journal/*.md", ".github/**"] }
  assert.deepEqual(
    forbiddenHits(r, [
      { path: "docs/journal/2026-01-01-x.md", status: "A" },
      { path: "docs/journal/old.md", status: "M" },
      { path: "docs/journal/gone.md", status: "D" },
      { path: "docs/journal/deep/x.md", status: "A" },
      "docs/journal/plain.md",
      { path: ".github/workflows/new.yml", status: "A" },
    ]),
    ["docs/journal/old.md", "docs/journal/gone.md", "docs/journal/deep/x.md", "docs/journal/plain.md", ".github/workflows/new.yml"],
  )
})
