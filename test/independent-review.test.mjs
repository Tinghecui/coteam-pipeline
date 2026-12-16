// review.people: a pull request a person opened (or a local session of theirs) gets the review as
// its commit status. Approved is success at every level, the level is only a label; rejected and
// "could not decide" are failure; a review that did not happen is error. No decision item, no
// rework, no merge. The pipeline's own pull requests and review.shadow are judged as before.
// Run: node --test test/independent-review.test.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadConfig, reviewKind } from "../cli/core/config.mjs"
import { mark, parseMark } from "../cli/core/marks.mjs"
import { buildReviewPrompt } from "../cli/core/prompts.mjs"
import { run } from "../cli/roles/review.mjs"

const HOME = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")
const HEAD = "a".repeat(40)
const NEWER = "e".repeat(40)
const REPO = "acme/app"

// The product's rules (cowork-codeg .cowork/autopilot/policy.yml:4-8, 54-59, 137-141, 150-162)
// as the engine writes them: agent pull requests of the product's own scheduler sit on
// autopilot/ and claude/; the rest are people's (or their local sessions') and the level does
// not hold them back. Most tests below hold the merge on a rejection (people_blocks: true);
// the product's own rule today (lib.mjs:1633-1636, 1656-1659) is the default, which does not.
const PRODUCT = `version: 1
mode: on
base: main
review:
  people: true
  people_blocks: true
  agent_branches: [autopilot/, claude/]
  shadow: [team/]
risk:
  forbidden: [".github/**", ".coteam/**"]
  level3:
    - src-tauri/src/web/auth.rs
    - src-tauri/src/web/proxy_auth.rs
    - e2e/web/p0-*.spec.mjs
  level2:
    - e2e/web/lib.mjs
    - e2e/web/playwright.config.mjs
  level1:
    - paths: ["src/app/**/page.tsx"]
      when: added
      why: a new page
merge:
  auto_max_level: 1
  act_on_recommendation: true
`
const product = (extra = "") => loadConfig(PRODUCT + extra)

const pull = (o = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "Share the test helpers",
  body: "Fixes #12",
  labels: [{ name: "level:0" }],
  head: { sha: HEAD, ref: "feature/helpers", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO } },
  mergeable: true,
  mergeable_state: "clean",
  ...o,
})
const on = (ref, o = {}) => pull({ head: { sha: HEAD, ref, repo: { full_name: REPO } }, ...o })
const good = (o = {}) => ({ verdict: "approve", level: 0, problems: [], followups: [], summary: "Moves a helper. Approved.", ...o })
const answer = (output, o = {}) => ({ ok: true, output, usage: { turns: 5, usd: 0.2, models: ["m-review"] }, rc: 0, ...o })

// GitHub (a route table that records every write), git (answers by command) and the agent.
function fake({ pr = pull(), later = null, files = ["e2e/web/lib.mjs"], merge = true, claude = answer(good()), cfg = product(), ledger = [], comments = [] } = {}) {
  const calls = { writes: [], git: [], agent: [], ledger: [], reads: 0 }
  const gh = {
    repo: REPO,
    get(path) {
      if (path === "pulls/7") return calls.reads++ === 0 ? pr : later || pr
      if (path === "issues/12") return { number: 12, title: "Share the helpers", body: "The helpers are copied." }
      if (path.startsWith("labels/")) throw new Error("gh api failed (1): HTTP 404")
      throw new Error(`unexpected GET ${path}`)
    },
    list(path) {
      if (path === "issues/7/comments?per_page=100") return comments
      throw new Error(`unexpected LIST ${path}`)
    },
    post(path, body) {
      calls.writes.push(["POST", path, body])
      return path.endsWith("/comments") ? { id: 900, html_url: "https://example.test/c/900" } : {}
    },
    patch: (path, body) => calls.writes.push(["PATCH", path, body]),
    put: (path, body) => calls.writes.push(["PUT", path, body]),
    del: (path) => calls.writes.push(["DELETE", path]),
    dispatch: (...a) => calls.writes.push(["DISPATCH", ...a]),
  }
  const answerGit = (args) => {
    const a = args.join(" ")
    calls.git.push(a)
    if (a.startsWith("fetch ")) return merge ? "" : null
    if (a.startsWith("rev-parse -q --verify refs/pipeline/merge^2")) return HEAD
    if (a === "rev-parse refs/pipeline/merge^1") return `${"b".repeat(40)}\n`
    if (a === "rev-parse refs/pipeline/merge") return `${"d".repeat(40)}\n`
    if (a.includes("--name-status")) return files.flatMap((f) => (typeof f === "string" ? ["M", f] : [f.status, f.path])).map((s) => `${s}\0`).join("")
    if (a.includes("--stat")) return ` ${files.length} files changed\n`
    if (a.startsWith("diff ")) return "diff --git a b\n"
    return ""
  }
  const git = ({ cwd }) => {
    const must = (args) => {
      const r = answerGit(args)
      if (r === null) throw new Error(`git ${args[0]} failed`)
      return r
    }
    const soft = (args) => {
      const r = answerGit(args)
      return r === null ? { rc: 1, stdout: "", stderr: "fatal" } : { rc: 0, stdout: r, stderr: "" }
    }
    return { cwd, url: `https://github.test/${REPO}.git`, git: must, try: soft, remote: must, tryRemote: soft }
  }
  const io = {
    env: { GITHUB_RUN_ID: "55", GITHUB_REPOSITORY: REPO },
    now: () => new Date("2026-01-10T12:00:00Z"),
    log: () => {},
    gh,
    makeGit: git,
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), mkdtemp: (prefix) => `/tmp/${prefix}x1` },
    nonce: () => "n0nce",
    agent: async (opts) => (calls.agent.push(opts), claude),
    ledger: { read: () => ledger, append: (e) => calls.ledger.push(e) },
    home: HOME,
    config: cfg,
    botLogin: "pipeline-bot",
  }
  const posted = (suffix) => calls.writes.filter(([m, p]) => m === "POST" && p.endsWith(suffix)).map((w) => w[2])
  return {
    io,
    calls,
    statuses: (sha = HEAD) => posted(`statuses/${sha}`),
    body: () => posted("issues/7/comments")[0]?.body || "",
    labels: () => calls.writes.filter(([, p]) => p.includes("labels")),
    // what an independent review must never do: merge, push, dispatch a rework, open an item
    takesOver: () => calls.writes.some(([m, p]) => m === "PUT" || m === "PATCH" || m === "DISPATCH" || p === "issues") || calls.git.some((a) => /^push\b/.test(a)),
  }
}

test("reviewKind: one answer per branch, the same for the tick and the reviewer", () => {
  const cfg = product()
  const kinds = ["pipeline/12-fix", "pipeline/whatever", "team/12-x", "claude/fix-login", "autopilot/12-x", "feature/helpers", "pipelines/12-x", "pipeline-12-x", ""].map((ref) => reviewKind(ref, cfg))
  assert.deepEqual(kinds, ["managed", "managed", "shadow", "", "", "people", "people", "people", ""])
  // without review.people only the pipeline's own and the shadow prefixes are anybody's
  const off = loadConfig("version: 1\nreview:\n  shadow: [team/]\n")
  assert.deepEqual(["pipeline/12-fix", "team/1", "feature/helpers"].map((ref) => reviewKind(ref, off)), ["managed", "shadow", ""])
})

test("a person's pull request at level 2 by path, approved without options: success, the level-2 label, no decision item", async () => {
  const f = fake()
  const r = await run({ pr: 7 }, f.io)
  assert.deepEqual([r.outcome, r.verdict, r.level, r.state, r.waits, r.downgraded], ["reviewed", "approve", 2, "success", null, null])
  assert.deepEqual(f.statuses(), [
    { state: "pending", context: "pipeline/review", description: "Review in progress" },
    { state: "success", context: "pipeline/review", description: "Approved, level 2", target_url: "https://example.test/c/900" },
  ])
  assert.ok(f.labels().some(([m, p, b]) => m === "POST" && p === "issues/7/labels" && b.labels[0] === "level:2"))
  assert.ok(f.labels().some(([m, p]) => m === "DELETE" && p === "issues/7/labels/level%3A0"))
  const m = parseMark("review", f.body())
  assert.deepEqual([m.verdict, m.level, m.state, m.waits, m.people], ["approve", 2, "success", null, true])
  assert.ok(!("options" in m) && !("ask" in m) && !("downgraded" in m))
  assert.doesNotMatch(f.body(), /decision item|Not taken as an approval/i)
  // the ledger line is not counted against the issue its description names
  assert.deepEqual([f.calls.ledger[0].issue, f.calls.ledger[0].row, f.calls.ledger[0].outcome], [null, 0, "approve"])
  assert.equal(f.takesOver(), false)
  // the pipeline's own pull request with the same answer is still turned into needs_human (validateReview)
  const own = fake({ pr: on("pipeline/12-helpers") })
  const managed = await run({ pr: 7 }, own.io)
  assert.deepEqual([managed.verdict, managed.state, managed.waits], ["needs_human", "pending", "owner"])
  assert.match(managed.downgraded, /did not write the question/)
})

test("a person's pull request at level 3 by path, approved: success with the level-3 label, nothing waits for an owner", async () => {
  const f = fake({ files: ["src-tauri/src/web/auth.rs"] })
  const r = await run({ pr: 7 }, f.io)
  assert.deepEqual([r.level, r.state, r.waits], [3, "success", null])
  assert.deepEqual(f.statuses().at(-1), { state: "success", context: "pipeline/review", description: "Approved, level 3", target_url: "https://example.test/c/900" })
  assert.ok(f.labels().some(([, p, b]) => p === "issues/7/labels" && b.labels[0] === "level:3"))
  assert.doesNotMatch(f.body(), /pipeline:approved|waits for an owner/)
  // a new page (when: added) and a fixed case of the release gate: levels as the rules say
  const page = await run({ pr: 7 }, fake({ files: [{ path: "src/app/new/page.tsx", status: "A" }] }).io)
  const gate = await run({ pr: 7 }, fake({ files: ["e2e/web/p0-login.spec.mjs"] }).io)
  assert.deepEqual([page.level, page.state, gate.level, gate.state], [1, "success", 3, "success"])
  // the pipeline's own level-3 approval still waits for an owner
  const managed = await run({ pr: 7 }, fake({ pr: on("pipeline/12-auth"), files: ["src-tauri/src/web/auth.rs"] }).io)
  assert.deepEqual([managed.state, managed.waits], ["pending", "owner"])
})

test("rejected, or approved with a problem listed: failure, whatever the mode is for people's pull requests", async () => {
  const problems = [{ kind: "logic", where: "e2e/web/lib.mjs:3", what: "The wait never ends." }]
  const fakes = [good({ verdict: "reject", problems }), good({ problems })].map((output) => fake({ claude: answer(output) }))
  const results = await Promise.all(fakes.map((f) => run({ pr: 7 }, f.io)))
  for (const [i, f] of fakes.entries()) {
    assert.deepEqual([results[i].verdict, results[i].state], ["reject", "failure"])
    assert.deepEqual(f.statuses().at(-1).state, "failure")
    assert.ok(f.body().includes("1. [logic] `e2e/web/lib.mjs:3`: The wait never ends."))
    assert.doesNotMatch(f.body(), /goes back to the executor/)
    assert.equal(f.takesOver(), false)
  }
  // record mode does not turn a rejection into success either
  const record = fake({ cfg: loadConfig(PRODUCT.replace("mode: on", "mode: record")), claude: answer(good({ verdict: "reject", problems })) })
  assert.equal((await run({ pr: 7 }, record.io)).state, "failure")
})

test("could not decide, out of time, no valid answer, out of quota, over the day's budget: never success, and the comment says what to do", async () => {
  const cases = [
    ["needs_human", answer(good({ verdict: "needs_human", level: 1, ask: "Is a shared wait what the team wants?" })), "failure"],
    ["unknown verdict", answer(good({ verdict: "maybe" })), "failure"],
    ["timeout", { ok: false, output: null, usage: { turns: 30, usd: 1, models: [] }, rc: 124 }, "error"],
    ["no output", { ok: false, output: null, usage: { turns: 3, usd: 0.1, models: [] }, rc: 1 }, "error"],
    ["not an object", { ok: true, output: "approve", usage: { turns: 3, usd: 0.1, models: [] }, rc: 0 }, "error"],
    ["quota", { ok: false, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "quota" }, rc: 1 }, "error"],
  ]
  const fakes = cases.map(([, claude]) => fake({ claude }))
  const results = await Promise.all(fakes.map((f) => run({ pr: 7 }, f.io)))
  for (const [i, [what, , state]] of cases.entries()) {
    assert.equal(results[i].state, state, what)
    assert.deepEqual(fakes[i].statuses().at(-1).state, state, what)
    assert.equal(fakes[i].takesOver(), false, what)
    // no verdict, no level: a review that did not happen leaves the labels as they are
    if (state === "error") assert.deepEqual(fakes[i].labels(), [], what)
  }
  const unsure = fake({ claude: cases[0][1] })
  await run({ pr: 7 }, unsure.io)
  assert.equal(unsure.statuses().at(-1).description, "Not approved: the reviewer could not decide, a person has to judge; see the review comment")
  assert.match(unsure.body(), /\*\*For a person to judge\*\*: Is a shared wait what the team wants\?/)
  assert.match(unsure.body(), /a person judges/)
  const late = fake({ claude: cases[2][1] })
  await run({ pr: 7 }, late.io)
  assert.match(late.statuses().at(-1).description, /^Review did not run: the reviewer did not finish within 20 minutes/)
  assert.match(late.body(), /Start the review workflow by hand, or push a new commit|started again automatically/)
  assert.deepEqual([parseMark("review", late.body()).failed, parseMark("review", late.body()).people], [true, true])
  // the day's budget is spent: error with the reason, before any agent runs
  const spent = fake({ ledger: [{ at: "2026-01-10T08:00:00Z", role: "executor", issue: 3, usd: 31, turns: 50, outcome: "fixed" }] })
  const b = await run({ pr: 7 }, spent.io)
  assert.deepEqual([b.state, b.unavailable, spent.calls.agent.length], ["error", "budget", 0])
  assert.match(spent.statuses().at(-1).description, /^Review did not run: budget:/)
})

test("review.people_blocks off, the default: every conclusion is a success status that says what the review found; labels as ever", async () => {
  const open = loadConfig(PRODUCT.replace("  people_blocks: true\n", ""))
  assert.equal(open.review.people_blocks, false)
  const problems = [{ kind: "logic", where: "e2e/web/lib.mjs:3", what: "The wait never ends." }]
  const cases = [
    ["approve", answer(good()), "approve", /^Approved, level 2$/],
    ["reject", answer(good({ verdict: "reject", problems })), "reject", /^Does not hold the merge: Rejected: 1 problem, see the review comment$/],
    ["approve with a problem", answer(good({ problems })), "reject", /^Does not hold the merge: Rejected: 1 problem/],
    ["needs_human", answer(good({ verdict: "needs_human", ask: "Is a shared wait wanted?" })), "needs_human", /^Does not hold the merge: Not approved: the reviewer could not decide/],
    ["timeout", { ok: false, output: null, usage: { turns: 30, usd: 1, models: [] }, rc: 124 }, undefined, /^Does not hold the merge: Review did not run: the reviewer did not finish within 20 minutes/],
    ["quota", { ok: false, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "quota" }, rc: 1 }, undefined, /^Does not hold the merge: Review did not run: the agent is unavailable/],
  ]
  const fakes = cases.map(([, claude]) => fake({ cfg: open, claude }))
  const results = await Promise.all(fakes.map((f) => run({ pr: 7 }, f.io)))
  for (const [i, [what, , verdict, description]] of cases.entries()) {
    const [r, f] = [results[i], fakes[i]]
    assert.deepEqual([r.state, r.verdict, f.statuses().at(-1).state], ["success", verdict, "success"], what)
    assert.match(f.statuses().at(-1).description, description, what)
    assert.equal(f.takesOver(), false, what)
    // a review that ran labels the level, whatever it concluded; one that did not, nothing
    assert.equal(f.labels().some(([m, p, b]) => m === "POST" && p === "issues/7/labels" && b.labels[0] === "level:2"), verdict !== undefined, what)
  }
  // the mark keeps the real verdict; the comment says the status does not hold the merge
  const rejected = fakes[1]
  assert.deepEqual([parseMark("review", rejected.body()).verdict, parseMark("review", rejected.body()).state], ["reject", "success"])
  assert.ok(rejected.body().includes("1. [logic] `e2e/web/lib.mjs:3`: The wait never ends."))
  assert.match(rejected.body(), /does not hold the merge \(`review\.people_blocks` is off\)/)
  assert.doesNotMatch(rejected.body(), /these block the merge/)
  assert.match(rejected.body(), /\*\*Problems\*\* \(why the reviewer rejected it\)/)
  assert.doesNotMatch(fakes[0].body(), /people_blocks/)
  assert.match(fakes[4].body(), /does not hold the merge/)
  // a conflict and the day's budget: success too, saying so
  const conflict = fake({ cfg: open, merge: false, later: pull({ mergeable: false, mergeable_state: "dirty" }) })
  const spent = fake({ cfg: open, ledger: [{ at: "2026-01-10T08:00:00Z", role: "executor", issue: 3, usd: 31, turns: 50, outcome: "fixed" }] })
  const [c, b] = await Promise.all([run({ pr: 7 }, conflict.io), run({ pr: 7 }, spent.io)])
  assert.deepEqual([c.state, b.state], ["success", "success"])
  assert.match(conflict.statuses().at(-1).description, /^Does not hold the merge: Review did not run: the PR conflicts with main/)
  // the pipeline's own pull requests are not touched by the key
  const own = await run({ pr: 7 }, fake({ cfg: open, pr: on("pipeline/12-auth"), files: ["src-tauri/src/web/auth.rs"] }).io)
  assert.deepEqual([own.state, own.waits], ["pending", "owner"])
})

test("a person's pull request that conflicts with the base: error that says to resolve it, and a failed mark so it is not asked again and again", async () => {
  const f = fake({ merge: false, later: pull({ mergeable: false, mergeable_state: "dirty" }) })
  const r = await run({ pr: 7 }, f.io)
  assert.deepEqual([r.outcome, r.state], ["failed", "error"])
  assert.match(f.statuses().at(-1).description, /conflicts with main: resolve the conflict and push/)
  assert.deepEqual([parseMark("review", f.body()).failed, parseMark("review", f.body()).attempt], [true, 1])
  // the pipeline's own: as before, pending and no mark (the tick reworks it)
  const own = fake({ pr: on("pipeline/12-x"), merge: false, later: on("pipeline/12-x", { mergeable: false, mergeable_state: "dirty" }) })
  const managed = await run({ pr: 7 }, own.io)
  assert.deepEqual([managed.outcome, managed.state, own.body()], ["conflict", "pending", ""])
})

test("who gets which review: another scheduler's agent branch is left alone, a look-alike of the pipeline's prefix is a person's", async () => {
  const agents = ["claude/fix-login", "autopilot/12-paging"].map((ref) => [ref, fake({ pr: on(ref) })])
  const left = await Promise.all(agents.map(([, f]) => run({ pr: 7 }, f.io)))
  for (const [i, [ref, f]] of agents.entries()) assert.deepEqual([left[i].outcome, f.calls.writes, f.calls.agent.length], ["skipped", [], 0], ref)
  // pipelines/12-x is not on pipeline/: it does not become the pipeline's work, and the
  // issue its number names is not charged for the review
  const alike = fake({ pr: on("pipelines/12-x"), files: ["src-tauri/src/web/auth.rs"] })
  const r = await run({ pr: 7 }, alike.io)
  assert.deepEqual([r.state, r.waits, parseMark("review", alike.body()).people, alike.calls.ledger[0].issue], ["success", null, true, null])
  // without review.people a person's pull request is nobody's, as before
  const off = fake({ cfg: loadConfig(PRODUCT.replace("  people: true\n", "")) })
  assert.deepEqual([(await run({ pr: 7 }, off.io)).outcome, off.calls.writes], ["skipped", []])
})

test("a second opinion stays a comment, and drafts, forks and other bases are not reviewed, with review.people on", async () => {
  const shadow = fake({ pr: on("team/12-x"), files: ["src-tauri/src/web/auth.rs"] })
  const s = await run({ pr: 7 }, shadow.io)
  assert.deepEqual([s.outcome, shadow.statuses(), shadow.labels()], ["reviewed", [], []])
  assert.equal(parseMark("review", shadow.body()), null)
  assert.ok(parseMark("shadow", shadow.body()))
  const skipped = [
    ["draft", pull({ draft: true })],
    ["fork", pull({ head: { sha: HEAD, ref: "feature/helpers", repo: { full_name: "mallory/app" } } })],
    ["no repository", pull({ head: { sha: HEAD, ref: "feature/helpers", repo: null } })],
    ["other base", pull({ base: { ref: "release", repo: { full_name: REPO } } })],
  ]
  const fakes = skipped.map(([, pr]) => fake({ pr }))
  const results = await Promise.all(fakes.map((f) => run({ pr: 7 }, f.io)))
  for (const [i, [what]] of skipped.entries()) assert.deepEqual([results[i].outcome, fakes[i].calls.writes, fakes[i].calls.agent.length], ["skipped", [], 0], what)
  // a head that already has a verdict is not reviewed again
  const done = fake({ comments: [{ id: 1, body: mark("review", { sha: HEAD, verdict: "approve", level: 2, people: true }), created_at: "2026-01-09T00:00:00Z", updated_at: "2026-01-09T00:00:00Z", user: { login: "pipeline-bot" } }] })
  assert.match((await run({ pr: 7 }, done.io)).reason, /already reviewed/)
})

test("a review that ends after a newer commit was pushed: its status is on its own commit, the level label is left to the newer one", async () => {
  const f = fake({ files: ["src-tauri/src/web/auth.rs"], later: pull({ head: { sha: NEWER, ref: "feature/helpers", repo: { full_name: REPO } } }) })
  const r = await run({ pr: 7 }, f.io)
  assert.deepEqual([r.state, r.level], ["success", 3])
  assert.equal(f.statuses().at(-1).state, "success")
  assert.deepEqual([f.statuses(NEWER), f.labels()], [[], []])
  assert.equal(parseMark("review", f.body()).sha, HEAD)
})

test("the reviewer of a person's pull request is told so, and is not asked for options; the pipeline's prompt is unchanged", () => {
  const template = readFileSync(`${HOME}/prompts/reviewer.md`, "utf8")
  const cfg = product()
  const prompt = (people) => buildReviewPrompt({ template, config: cfg, pr: { number: 7, title: "t", body: "b", labels: [] }, diffStat: " a | 1 +", nonce: "n", ...(people === undefined ? {} : { people }) })
  const own = prompt()
  assert.equal(prompt(false), own)
  assert.match(own, /For level 2 you \*\*must\*\* give:/)
  assert.match(own, /The code was written by another model\./)
  const theirs = prompt(true)
  assert.doesNotMatch(theirs, /For level 2 you \*\*must\*\* give|The code was written by another model|"Evidence" part|\{\{/)
  assert.match(theirs, /written by a person/)
  assert.match(theirs, /leave `ask`, `options` and `recommend` out/)
  // the reasons to reject are the same
  for (const p of [own, theirs]) assert.match(p, /\*\*reject\*\* only for these four reasons[\s\S]*4\. `tests_missing`/)
})
