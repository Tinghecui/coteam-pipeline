// A drafted spec (core/features.mjs) once an owner approves it with the work label
// (core/approval.mjs): the first claim locks the version work starts on, every later row, rework,
// review and merge goes by that version, and when the body changes, the approval is taken back,
// the spec is gone or cannot be read, the work stops: nothing more is dispatched, reviewed or
// merged for it, the open pull requests stay, and the reason is said once.
// The spec is the two-row fixture of A4 (test/fixtures/feature/valid.md: row 2 depends on row 1).
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { lockBody, specGate } from "../cli/core/approval.mjs"
import { issueDigest } from "../cli/core/authorize.mjs"
import { DEFAULTS } from "../cli/core/config.mjs"
import { specMark } from "../cli/core/features.mjs"
import { orderId } from "../cli/core/handoff.mjs"
import { findMarks, mark, parseMark } from "../cli/core/marks.mjs"
import { planTick } from "../cli/core/plan.mjs"
import { makeGit } from "../cli/io/git.mjs"
import { prepare, run as fix } from "../cli/roles/fix.mjs"
import { agent as reviewAgent, prepare as reviewPrepare, publish as reviewPublish } from "../cli/roles/review.mjs"
import { gather } from "../cli/roles/tick.mjs"

const HOME = resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO = "acme/app"
const BOT = "coteam-pipeline[bot]"
const OWNER = "ann"
const NOW = new Date("2026-12-16T12:00:00Z")
const at = (hhmm) => `2026-12-16T${hhmm}:00Z`
const SHA1 = "a1".repeat(20)
const VALID = readFileSync(`${HOME}/test/fixtures/feature/valid.md`, "utf8")
const BODY = `${specMark({ repo: REPO, origin: 3, event: 9 })}\nDrafted by the pipeline from #3.\n\n${VALID}`
const NO_SPLIT = BODY.slice(0, BODY.indexOf("## PR split"))
const OPEN = BODY.replace("## Open questions\n\nnone\n", "## Open questions\n\n1. On for teams?\n")

const config = (over = {}) =>
  structuredClone({
    ...DEFAULTS,
    mode: "on",
    owners: [OWNER],
    ...over,
    labels: { ...DEFAULTS.labels, feature: "feature", ...over.labels },
    limits: { ...DEFAULTS.limits, max_parallel: 4, ...over.limits },
    merge: { ...DEFAULTS.merge, auto_max_level: 1, ...over.merge },
  })
const OFF = config({ labels: { feature: "" } })

// ---------- the tick's part (core/plan.mjs, pure) ----------

const ev = (by = OWNER, o = {}) => ({ id: o.id ?? 4242, label: "pipeline", by, bot: false, at: o.at ?? at("10:00") })
let nextId = 600
const cm = (body, by = BOT, time = at("10:30")) => ({ id: nextId++, body, created_at: time, updated_at: time, user: { login: by } })
const spec = (o = {}) => ({ number: 10, title: "Keep drafts local", body: BODY, labels: ["pipeline"], state_reason: null, created_at: at("09:00"), user: { login: BOT }, comments: [], labeled: [ev()], ...o })
// The lock the first claim wrote, for the spec as it read then.
const locked = (s = spec(), o = {}) => cm(lockBody({ digest: issueDigest(s), event: 4242, by: OWNER, issue: 10, row: 1, ...o }), BOT, at("10:05"))
// Row 1's pull request: reviewed, approved at level 0, its checks green: it merges unless held.
const pr = (o = {}) => ({
  number: 20,
  title: "Server: store the switch",
  body: "Part of #10",
  draft: false,
  node_id: "N20",
  labels: [],
  head: { ref: "pipeline/10-r1-server-store-the-switch", sha: SHA1 },
  mergeable: true,
  mergeable_state: "clean",
  comments: [cm(`${mark("review", { sha: SHA1, verdict: "approve", level: 0, state: "success" })}\nApproved.`, BOT, at("11:00"))],
  statuses: [{ context: "pipeline/review", state: "success", description: "", target_url: "", created_at: at("11:00"), updated_at: at("11:00") }],
  checkRuns: [{ name: "test", status: "completed", conclusion: "success" }],
  approved: null,
  ...o,
})
const state = (o = {}) => ({ issues: [], prs: [], otherPrs: [], closedPrs: [], items: [], ledger: [], runs: { fix: [], review: [] }, maintainers: [], markAuthors: [BOT], repoHasChecks: true, refsDone: {}, ...o })
const plan = (s, cfg = config()) => planTick(state(s), cfg, NOW)
const fixes = (p) => p.dispatchFix.map((d) => [d.issue, d.row])
const workWrites = (p) => ["merge", "dispatchFix", "dispatchRework", "dispatchReview", "openItems", "applyAnswers", "applyDefaults", "update", "carry"].flatMap((k) => p[k])
const frozenNotices = (p) => p.notices.filter((x) => x.actions.some((a) => a.do === "comment" && /pipeline-spec-frozen /.test(a.body)))

test("an owner's work label approves a drafted spec: row 1 is dispatched; anyone else's label, even a login of authorize.work.people, approves nothing", () => {
  assert.deepEqual(fixes(plan({ issues: [spec()] })), [[10, 1]])
  for (const [labeled, cfg] of [
    [[ev("mallory")], config()],
    [[ev("bob")], config({ authorize: { work: { strict: true, people: ["bob"] } } })],
    [[{ ...ev(BOT), bot: true }], config()],
    [[], config()],
  ]) {
    const p = plan({ issues: [spec({ labeled })] }, cfg)
    assert.deepEqual(fixes(p), [], JSON.stringify(labeled))
    assert.match(p.notes.join("\n"), /#10 is a drafted spec and is not approved/)
    assert.equal(p.board.find((e) => e.issue === 10).state, "owner")
  }
  // events that cannot be read: nothing this round, said so
  const p = plan({ issues: [spec({ labeled: null })] })
  assert.deepEqual(fixes(p), [])
  assert.match(p.notes.join("\n"), /could not be read/)
})

test("the two-row fixture: row 2 is dispatched only once row 1 is merged, under the same lock", () => {
  const s = spec({ comments: [locked()] })
  assert.deepEqual(fixes(plan({ issues: [s], prs: [pr({ statuses: [], comments: [] })] })), [])
  const merged = { number: 20, title: "x", head: { ref: "pipeline/10-r1-server-store-the-switch", sha: SHA1 }, merged_at: at("11:30"), merge_commit_sha: "b".repeat(40), closed_at: at("11:30"), labels: [] }
  const p = plan({ issues: [s], closedPrs: [merged] })
  assert.deepEqual(fixes(p), [[10, 2]])
  assert.equal(frozenNotices(p).length, 0)
})

test("after the work started, the body edited, the label taken off or put on again, or the spec closed: nothing more is dispatched, reviewed or merged; one notice, and three more rounds add none", () => {
  const base = spec({ comments: [locked()] })
  // as it was approved: the pull request of row 1 merges
  assert.deepEqual(plan({ issues: [base], prs: [pr()] }).merge.map((m) => m.pr), [20])
  const cases = {
    edited: { issues: [{ ...base, body: BODY.replace("off by default", "on by default") }], why: /changed after the work started/ },
    "split table deleted": { issues: [{ ...base, body: NO_SPLIT }], why: /changed after the work started/ },
    "put on again": { issues: [{ ...base, labeled: [ev(), ev(OWNER, { id: 4243, at: at("11:10") })] }], why: /put on again after the work started/ },
    // the label taken off: the issue is no longer a work issue, the tick reads it for its pull request
    "taken off": { issues: [], specs: [{ ...base, state: "open", labels: [] }], why: /no longer approved/ },
    closed: { issues: [], specs: [{ ...base, state: "closed" }], why: /was closed/ },
  }
  for (const [name, c] of Object.entries(cases)) {
    let s = state({ issues: c.issues, specs: c.specs || [], prs: [pr()] })
    let p = planTick(s, config(), NOW)
    assert.deepEqual(workWrites(p), [], name)
    const [notice] = frozenNotices(p)
    assert.equal(frozenNotices(p).length, 1, name)
    assert.equal(notice.on, 10, name)
    assert.match(notice.actions[0].body, c.why, name)
    assert.match(notice.actions[0].body, /follow-up spec/, name)
    assert.match(p.board.find((e) => e.pr === 20).text, c.why, name)
    // the notice is written; the next rounds say nothing more and still do nothing
    const written = cm(notice.actions[0].body, BOT, at("12:00"))
    for (let k = 0; k < 3; k++) {
      s = structuredClone(s)
      for (const i of [...s.issues, ...s.specs]) if (i.number === 10 && !i.comments.some((x) => x.id === written.id)) i.comments.push(written)
      p = planTick(s, config(), NOW)
      assert.deepEqual([workWrites(p), frozenNotices(p)], [[], []], `${name}, round ${k + 2}`)
    }
  }
})

test("a frozen spec stays frozen once said so, even when the body is put back; an unreadable spec only waits and is looked at again", () => {
  const base = spec({ comments: [locked()] })
  const p = plan({ issues: [{ ...base, body: `${BODY}\nmore` }], prs: [pr()] })
  const said = cm(frozenNotices(p)[0].actions[0].body, BOT, at("12:00"))
  const back = plan({ issues: [{ ...base, comments: [...base.comments, said] }], prs: [pr()] })
  assert.deepEqual([workWrites(back), frozenNotices(back)], [[], []])
  // not readable this round: held, no notice; readable again and unchanged: merged
  const blind = plan({ issues: [], specs: [{ number: 10, unreadable: true }], prs: [pr()] })
  assert.deepEqual([workWrites(blind), frozenNotices(blind)], [[], []])
  assert.match(blind.notes.join("\n"), /#10 .*could not be read/)
  assert.deepEqual(plan({ issues: [], specs: [{ ...base, state: "open" }], prs: [pr()] }).merge.map((m) => m.pr), [20])
  // gone: said once on the pull request, nothing merged
  const gone = plan({ issues: [], specs: [{ number: 10, missing: true }], prs: [pr()] })
  assert.deepEqual(workWrites(gone), [])
  assert.deepEqual(frozenNotices(gone).map((n) => n.on), [20])
  const prSaid = cm(frozenNotices(gone)[0].actions[0].body, BOT, at("12:00"))
  assert.deepEqual(frozenNotices(plan({ issues: [], specs: [{ number: 10, missing: true }], prs: [pr({ comments: [...pr().comments, prSaid] })] })), [])
})

test("the split table deleted, or open questions, before any work: not a single task, nothing dispatched", () => {
  for (const body of [NO_SPLIT, OPEN]) {
    const p = plan({ issues: [spec({ body })] })
    assert.deepEqual([fixes(p), frozenNotices(p)], [[], []])
    assert.match(p.notes.join("\n"), /#10 is a drafted spec (and has no PR split table any more|with open questions)/)
  }
})

test("a follow-up spec does not take over the old one's progress by row number", () => {
  const old = spec({ comments: [locked(), cm(`${mark("row-done", { row: 1, pr: 20 })}\nRow 1 merged.`)] })
  const next = spec({ number: 11, body: `${specMark({ repo: REPO, origin: 10, event: 12 })}\n${VALID}`, comments: [], labeled: [ev(OWNER, { id: 5000 })] })
  const p = plan({ issues: [old, next] })
  assert.deepEqual(fixes(p).toSorted(), [[10, 2], [11, 1]])
})

test("without labels.feature a drafted spec is an issue like any other: anyone's work label hands it over, and an edit stops nothing", () => {
  assert.deepEqual(fixes(plan({ issues: [spec({ labeled: [ev("mallory")] })] }, OFF)), [[10, 1]])
  const edited = spec({ body: `${BODY}\nmore`, comments: [locked()] })
  assert.deepEqual(plan({ issues: [edited], prs: [pr()] }, OFF).merge.map((m) => m.pr), [20])
})

test("specGate: approved, waiting, refused or frozen, with the version that froze it", () => {
  const s = spec()
  assert.equal(specGate(config(), s, [BOT]).ok, true)
  const g = specGate(config(), { ...s, comments: [locked()], body: `${BODY}\nx`, state: "open" }, [BOT])
  assert.deepEqual([g.frozen, g.why, g.noted, typeof g.version], [true, "changed", false, "string"])
  // a lock typed by somebody else is no lock
  assert.equal(specGate(config(), { ...s, comments: [{ ...locked(), user: { login: "mallory" } }], body: `${BODY}\nx` }, [BOT]).ok, true)
})

// ---------- what the tick reads (cli/roles/tick.mjs gather) ----------

test("gather: who labelled a drafted spec; the drafted spec of a pull request whose issue is not a work issue now; nothing more without labels.feature", async () => {
  const issues = {
    10: { number: 10, title: "Keep drafts local", body: BODY, state: "open", labels: [{ name: "pipeline" }], user: { login: BOT } },
    11: { number: 11, title: "Plain", body: "Do it.", state: "open", labels: [{ name: "pipeline" }], user: { login: "carol" } },
    12: { number: 12, title: "Unlabelled spec", body: BODY, state: "open", labels: [], user: { login: BOT } },
  }
  const ioFor = (cfg) => {
    const reads = []
    const gh = {
      repo: REPO,
      get: (path) => {
        reads.push(path)
        let m
        if ((m = /^issues\/(\d+)$/.exec(path))) {
          if (m[1] === "13") throw new Error("gh api failed (1): HTTP 404 Not Found")
          if (m[1] === "14") throw new Error("gh api failed (1): HTTP 502 Bad Gateway")
          return structuredClone(issues[m[1]])
        }
        if (path.startsWith("pulls/")) return { number: Number(path.slice(6)), state: "open", mergeable: true, head: { ref: `pipeline/${{ 21: 12, 22: 13, 23: 14, 24: 11 }[path.slice(6)]}-r1-x`, sha: SHA1 }, labels: [] }
        if (path.startsWith("commits/")) return path.includes("check-runs") ? { check_runs: [] } : { statuses: [] }
        if (path.startsWith("pulls?state=closed") || path.startsWith("issues?state=closed")) return []
        if (path.startsWith("actions/workflows/")) return { workflow_runs: [] }
        throw new Error(`unexpected GET ${path}`)
      },
      list: (path) => {
        reads.push(path)
        if (path.startsWith("issues?state=open&labels=pipeline&")) return [issues[10], issues[11]]
        if (path.startsWith("issues?state=open&labels=")) return []
        if (/^issues\/\d+\/comments/.test(path)) return []
        if (/^issues\/\d+\/events/.test(path)) return [rawEv(OWNER)]
        if (path.startsWith("pulls?state=open")) return [21, 22, 23, 24].map((n) => ({ number: n, head: { ref: `pipeline/${{ 21: 12, 22: 13, 23: 14, 24: 11 }[n]}-r1-x`, sha: SHA1, repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } }, labels: [] }))
        throw new Error(`unexpected LIST ${path}`)
      },
    }
    return { reads, io: { config: cfg, env: {}, gh, now: () => NOW, log: () => {}, proc: { run: () => ({ rc: 0 }) }, ledger: { read: () => [] }, botLogin: BOT } }
  }
  const on = ioFor(config({ board: false }))
  const { state: s } = await gather(on.io)
  const ten = s.issues.find((i) => i.number === 10)
  assert.deepEqual([ten.user.login, ten.labeled.map((e) => e.id)], [BOT, [4242]])
  assert.equal(s.issues.find((i) => i.number === 11).labeled, undefined)
  assert.deepEqual(
    s.specs.map((x) => [x.number, Boolean(x.missing), Boolean(x.unreadable), x.labels]),
    [
      [12, false, false, []],
      [13, true, false, undefined],
      [14, false, true, undefined],
    ],
  )
  const off = ioFor(config({ board: false, labels: { feature: "" } }))
  const { state: o } = await gather(off.io)
  assert.deepEqual(o.specs, [])
  assert.ok(!off.reads.some((p) => /^issues\/(1[0-4])\/events|^issues\/1[2-4]$/.test(p)), off.reads.join("\n"))
})

// ---------- the executor (cli/roles/fix.mjs) against a real git repository ----------

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim()
const put = (dir, path, text) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}
const output = {
  summary: "Store the draft switch.",
  plain: { what: "The account keeps the switch.", decided_myself: [], risk: "Revert this pull request.", verify: "Run the tests." },
  files: [{ path: "src/server/account.js", why: "the switch" }],
  evidence: { red: { command: "npm test", output: "no switch" }, green: { command: "npm test", output: "ok" }, checks: [] },
  not_verified: [],
}
const rawEv = (by, time = at("10:00"), o = {}) => ({ id: o.id ?? 4242, event: o.event || "labeled", label: { name: "pipeline" }, actor: { login: by, type: "User" }, created_at: time })

// Issue 5 is a drafted spec labelled by `labeledBy`; every write is recorded.
function world({ cfg = config(), events = [rawEv(OWNER)], comments = [], body = BODY } = {}) {
  const root = mkdtempSync(join(tmpdir(), "spec-approval-test-"))
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  sh(root, "init", "-q", "--bare", "-b", "main", remote)
  sh(root, "clone", "-q", remote, work)
  put(work, "src/server/account.js", "export const account = {}\n")
  sh(work, "add", "-A")
  sh(work, "commit", "-q", "-m", "first")
  sh(work, "push", "-q", "origin", "HEAD:main")
  const w = {
    root,
    issue: { number: 5, title: "Keep drafts local", body, state: "open", labels: [{ name: "pipeline" }], user: { login: BOT } },
    comments: { 5: [...comments] },
    events: { 5: [...events] },
    created: [],
    posted: [],
    entries: [],
    prompts: [],
    nextId: 100,
    meanwhile: () => {},
  }
  const stamp = "2026-12-16T12:00:00Z"
  const gh = {
    repo: REPO,
    get(path) {
      let m
      if ((m = /^issues\/(\d+)$/.exec(path))) return Number(m[1]) === 5 ? structuredClone(w.issue) : { number: Number(m[1]), pull_request: {}, state: "open" }
      if (path.startsWith("pulls?state=closed")) return []
      throw new Error(`unexpected GET ${path}`)
    },
    list(path) {
      let m
      if ((m = /^issues\/(\d+)\/comments/.exec(path))) return structuredClone(w.comments[m[1]] || [])
      if ((m = /^issues\/(\d+)\/events/.exec(path))) return structuredClone(w.events[m[1]] || [])
      if (path.startsWith("pulls?state=open")) return []
      throw new Error(`unexpected LIST ${path}`)
    },
    post(path, data) {
      let m
      if ((m = /^issues\/(\d+)\/comments$/.exec(path))) {
        const made = { id: w.nextId++, body: data.body, created_at: stamp, updated_at: stamp, user: { login: BOT } }
        ;(w.comments[m[1]] ||= []).push(made)
        w.posted.push({ on: Number(m[1]), body: data.body })
        return made
      }
      if (path === "pulls") {
        w.created.push(data)
        return { number: 50 }
      }
      throw new Error(`unexpected POST ${path}`)
    },
    patch(path, data) {
      const m = /^issues\/comments\/(\d+)$/.exec(path)
      if (m) for (const list of Object.values(w.comments)) for (const x of list) if (x.id === Number(m[1])) Object.assign(x, { body: data.body, updated_at: stamp })
      return {}
    },
  }
  w.io = {
    env: { GITHUB_RUN_ID: "77", GITHUB_REPOSITORY: REPO },
    now: () => NOW,
    log: () => {},
    gh,
    makeGit: ({ cwd }) => makeGit({ repo: REPO, token: "", cwd, url: remote }),
    proc: {
      run: (cmd, args) => {
        assert.equal(cmd, "rm")
        rmSync(args[1], { recursive: true, force: true })
        return { rc: 0, stdout: "", stderr: "" }
      },
      shell: () => ({ rc: 0, stdout: "", stderr: "" }),
    },
    fs: { read: (p) => readFileSync(p, "utf8"), write: (p, t) => writeFileSync(p, t), exists: (p) => existsSync(p), mkdtemp: (prefix) => mkdtempSync(join(root, prefix)) },
    agent: Object.assign(
      async (opts) => {
        w.prompts.push(opts.prompt)
        put(opts.cwd, "src/server/account.js", "export const account = { keepDraftsLocal: false }\n")
        w.meanwhile(w)
        return { ok: true, output, usage: { turns: 9, usd: 0.5, models: ["model-a"] }, rc: 0 }
      },
      { scratch: [] },
    ),
    ledger: { read: () => [...w.entries], append: (e) => w.entries.push(e) },
    nonce: () => "n0nce",
    home: HOME,
    repoDir: work,
    config: cfg,
    botLogin: BOT,
  }
  w.branches = () =>
    sh(root, "ls-remote", remote)
      .split("\n")
      .map((l) => l.split("\t")[1])
      .filter((r) => r?.startsWith("refs/heads/"))
      .map((r) => r.slice(11))
  w.marks = (kind) => findMarks(kind, w.comments[5] || [])
  return w
}

test("the first claim locks the spec as it reads then: the lock, the claim, the order and the result record it; row 2 goes by the same lock and writes no new one", async () => {
  const w = world()
  const res = await fix({ issue: 5 }, w.io)
  assert.equal(res.outcome, "pr", JSON.stringify(res))
  const digest = issueDigest(w.issue)
  assert.deepEqual(w.marks("spec-lock").map((m) => m.payload), [{ digest, event: 4242, by: OWNER, issue: 5, row: 1 }])
  assert.equal(w.marks("claim")[0].spec, digest)
  assert.deepEqual(w.marks("result").map((m) => [m.outcome, m.row, m.spec]), [["pr", 1, digest]])
  assert.match(w.created[0].head, /^pipeline\/5-r1-/)

  w.comments[5].push({ id: 900, body: `${mark("row-done", { row: 1, pr: 50 })}\nRow 1 merged.`, created_at: at("12:00"), updated_at: at("12:00"), user: { login: BOT } })
  const next = prepare({ issue: 5 }, w.io)
  assert.equal(next.go, true, JSON.stringify(next.result))
  assert.deepEqual([next.order.row, next.order.spec.lock], [2, { digest, event: 4242, issue: 5, row: 1 }])
  assert.equal(w.marks("spec-lock").length, 1)
})

test("between the claim and the push the body is edited, the label taken off or put on again: nothing is pushed and no pull request is opened", async () => {
  const cases = {
    edited: (w) => (w.issue.body = `${w.issue.body}\nAlso the mobile app.`),
    "split table deleted": (w) => (w.issue.body = NO_SPLIT),
    "taken off": (w) => (w.issue.labels = []),
    "put on again": (w) => w.events[5].push(rawEv(OWNER, at("11:59"), { id: 4300 })),
  }
  const runs = Object.entries(cases).map(([name, change]) => {
    const w = world()
    w.meanwhile = change
    return fix({ issue: 5 }, w.io).then((res) => ({ name, w, res }))
  })
  for (const { name, w, res } of await Promise.all(runs)) {
    assert.equal(res.outcome, "stale", `${name}: ${JSON.stringify(res)}`)
    assert.deepEqual([w.branches(), w.created], [["main"], []], name)
  }
})

test("fix started by hand does not start: a label by someone who is not an owner, no split table, open questions, or a body changed since the lock", async () => {
  const lock = { id: 90, body: lockBody({ digest: issueDigest({ title: "Keep drafts local", body: BODY }), event: 4242, by: OWNER, issue: 5, row: 1 }), created_at: at("10:05"), updated_at: at("10:05"), user: { login: BOT } }
  const cases = [
    [{ events: [rawEv("mallory")] }, "unauthorized", /only an owner approves a drafted spec/],
    [{ events: [rawEv("bob")], cfg: config({ authorize: { work: { strict: true, people: ["bob"] } } }) }, "unauthorized", /only an owner approves a drafted spec/],
    [{ body: NO_SPLIT }, "spec", /no PR split table any more/],
    [{ body: OPEN }, "spec", /open questions/],
    [{ comments: [lock], body: `${BODY}\nmore` }, "spec_frozen", /changed after the work started/],
  ]
  for (const [o, why, re] of cases) {
    const w = world(o)
    const res = await fix({ issue: 5 }, w.io)
    assert.deepEqual([res.outcome, res.why], ["skipped", why], JSON.stringify(o))
    assert.match(res.reason, re)
    assert.deepEqual([w.prompts.length, w.marks("claim").length, w.marks("spec-lock").length - (o.comments ? 1 : 0), w.entries.length, w.created.length], [0, 0, 0, 0, 0], JSON.stringify(o))
  }
})

// ---------- the reviewer (cli/roles/review.mjs prepare) ----------

function reviewIo({ issue = () => ({ number: 5, title: "Keep drafts local", body: BODY, state: "open", labels: [{ name: "pipeline" }], user: { login: BOT } }), comments = [], events = [rawEv(OWNER)], cfg = config() } = {}) {
  const writes = []
  const io = {
    config: cfg,
    env: { GITHUB_RUN_ID: "88", GITHUB_REPOSITORY: REPO },
    now: () => NOW,
    log: () => {},
    gh: {
      repo: REPO,
      get(path) {
        if (path === "pulls/50") return { number: 50, state: "open", draft: false, title: "Row 1", body: "Part of #5", labels: [], head: { ref: "pipeline/5-r1-server", sha: SHA1, repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } } }
        if (path === "issues/5") return issue()
        throw new Error(`gh api failed (1): HTTP 404 Not Found (${path})`)
      },
      list(path) {
        if (path.startsWith("issues/50/comments")) return []
        if (path.startsWith("issues/5/comments")) return structuredClone(comments)
        if (path.startsWith("issues/5/events")) return structuredClone(events)
        throw new Error(`unexpected LIST ${path}`)
      },
      post: (path, body) => (writes.push(["POST", path, body]), { html_url: "" }),
      patch: (path, body) => (writes.push(["PATCH", path, body]), {}),
      del: (path) => writes.push(["DELETE", path]),
    },
    ledger: { read: () => [], append: (e) => writes.push(["LEDGER", e]) },
    fs: { mkdtemp: (p) => `/tmp/${p}x`, read: (p) => readFileSync(p, "utf8") },
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    makeGit: () => {
      const no = () => {
        throw new Error("no checkout in this test")
      }
      return { url: "", git: no, try: no, remote: no, tryRemote: no }
    },
    botLogin: BOT,
  }
  return { io, writes }
}

test("the review of a row of a spec that is frozen, or cannot be read, does not start: no status, no comment, no agent; as approved it goes ahead", () => {
  const lock = { id: 90, body: lockBody({ digest: issueDigest({ title: "Keep drafts local", body: BODY }), event: 4242, by: OWNER, issue: 5, row: 1 }), created_at: at("10:05"), updated_at: at("10:05"), user: { login: BOT } }
  const edited = () => ({ number: 5, title: "Keep drafts local", body: `${BODY}\nmore`, state: "open", labels: [{ name: "pipeline" }], user: { login: BOT } })
  const cases = [
    [{ comments: [lock], issue: edited }, /changed after the work started/],
    [{ comments: [lock], events: [rawEv(OWNER), rawEv(OWNER, at("11:00"), { id: 4300 })] }, /put on again after the work started/],
    [
      {
        issue: () => {
          throw new Error("gh api failed (1): HTTP 502 Bad Gateway")
        },
      },
      /#5 .*could not be read/,
    ],
  ]
  for (const [o, why] of cases) {
    const r = reviewIo(o)
    const res = reviewPrepare({ pr: 50 }, r.io)
    assert.equal(res.go, false)
    assert.equal(res.result.outcome, "skipped")
    assert.match(res.result.reason, why)
    assert.deepEqual(r.writes, [])
  }
  // as approved: the review goes on (here as far as its checkout)
  const ok = reviewIo({ comments: [lock] })
  reviewPrepare({ pr: 50 }, ok.io)
  assert.ok(ok.writes.some(([m, p]) => m === "POST" && p === `statuses/${SHA1}`))
  // without labels.feature the reviewer does not even read the issue first
  const off = reviewIo({ comments: [lock], issue: edited, cfg: OFF })
  reviewPrepare({ pr: 50 }, off.io)
  assert.ok(off.writes.some(([m, p]) => m === "POST" && p === `statuses/${SHA1}`))
})

// The reviewer of row 1 as far as publish: the merge ref fetched, the agent approving.
function reviewRun({ cfg = config() } = {}) {
  const s = { spec: { number: 5, title: "Keep drafts local", body: BODY, state: "open", labels: [{ name: "pipeline" }], user: { login: BOT } }, events: [rawEv(OWNER)] }
  s.comments = [{ id: 90, body: lockBody({ digest: issueDigest(s.spec), event: 4242, by: OWNER, issue: 5, row: 1 }), created_at: at("10:05"), updated_at: at("10:05"), user: { login: BOT } }]
  const r = reviewIo({ cfg, issue: () => structuredClone(s.spec), comments: s.comments, events: s.events })
  const answer = (args) => {
    const a = args.join(" ")
    if (a.startsWith("rev-parse -q --verify refs/pipeline/merge^2")) return SHA1
    if (a === "rev-parse refs/pipeline/merge^1") return `${"b".repeat(40)}\n`
    if (a === "rev-parse refs/pipeline/merge") return `${"d".repeat(40)}\n`
    if (a.includes("--name-status")) return "M\0src/server/account.js\0"
    if (a.includes("--stat")) return " src/server/account.js | 4 ++--\n"
    if (a.startsWith("diff ")) return "diff --git a b\n"
    return ""
  }
  r.io.makeGit = ({ cwd }) => ({ cwd, url: `https://github.test/${REPO}.git`, git: answer, remote: answer, try: (a) => ({ rc: 0, stdout: answer(a), stderr: "" }), tryRemote: (a) => ({ rc: 0, stdout: answer(a), stderr: "" }) })
  r.io.nonce = () => "n0nce"
  r.io.home = HOME
  r.io.agent = async () => ({ ok: true, rc: 0, output: { verdict: "approve", level: 0, problems: [], followups: [], summary: "Row 1 as the spec says." }, usage: { turns: 9, usd: 0.31, models: ["m-review"] } })
  return { ...r, s }
}

test("the spec edited, or its approval taken back, while the reviewer runs: publish posts no verdict, no success and no level label; the run is in the ledger", async () => {
  const one = async (name, change) => {
    const r = reviewRun()
    const first = reviewPrepare({ pr: 50 }, r.io)
    assert.equal(first.go, true, name)
    const order = JSON.parse(JSON.stringify(first.order))
    const result = JSON.stringify(await reviewAgent(order, r.io))
    change(r.s)
    const before = r.writes.length
    const res = reviewPublish(order, result, r.io)
    const after = r.writes.slice(before)
    assert.deepEqual([res.outcome, res.sha], ["skipped", SHA1], name)
    assert.match(res.reason, /#5/, name)
    // no verdict and no approval: nothing but a status that is not success, and the ledger line
    assert.deepEqual(after.filter(([m]) => m !== "LEDGER").map(([m, p, b]) => [m, p, b?.state]), [["POST", `statuses/${SHA1}`, "pending"]], name)
    assert.equal(after.find(([m]) => m === "POST")[2].description, res.reason.slice(0, 140), name)
    assert.deepEqual(after.filter(([m]) => m === "LEDGER").map(([, e]) => [e.role, e.pr, e.outcome, e.usd]), [["reviewer", 50, "stale", 0.31]], name)
  }
  await one("body edited", (s) => (s.spec.body = `${BODY}\nAlso for teams.`))
  await one("label taken off", (s) => {
    s.spec.labels = []
    s.events.push(rawEv(OWNER, at("11:30"), { id: 4300, event: "unlabeled" }))
  })
  await one("label put on again", (s) => s.events.push(rawEv(OWNER, at("11:30"), { id: 4301 })))

  // as approved, the same run posts its verdict: success, the approval, the level label
  const r = reviewRun()
  const order = JSON.parse(JSON.stringify(reviewPrepare({ pr: 50 }, r.io).order))
  const res = reviewPublish(order, JSON.stringify(await reviewAgent(order, r.io)), r.io)
  assert.deepEqual([res.outcome, res.verdict, res.state], ["reviewed", "approve", "success"])
  const comment = r.writes.find(([m, p]) => m === "POST" && p === "issues/50/comments")
  assert.equal(parseMark("review", comment[2].body).verdict, "approve")
})

test("the spec frozen while the reviewer ran, whatever the reviewer left: no result, a failed checkout, a hook that failed, a timeout, an outage, a rejection: no review comment, no failure counted, no label; the status says why", () => {
  const verdict = (o) => ({ verdict: "reject", level: 0, problems: [{ kind: "logic", where: "src/server/account.js", what: "off by one" }], followups: [], summary: "No.", ...o })
  const usage = { turns: 9, usd: 0.31, models: ["m-review"] }
  const results = {
    "no result": [() => null, []],
    "checkout failed": [(id) => ({ v: 1, order: id, error: "checkout", reason: "fetch failed" }), []],
    "hook failed": [(id) => ({ v: 1, order: id, error: "hook", reason: "the review_extra hook failed", usage }), ["stale"]],
    "timed out": [(id) => ({ v: 1, order: id, rc: 124, output: null, usage }), ["stale"]],
    "not usable": [(id) => ({ v: 1, order: id, rc: 1, output: null, usage: { turns: 0, usd: 0, models: [], unavailable: "quota" } }), ["unavailable"]],
    rejected: [(id) => ({ v: 1, order: id, rc: 0, output: verdict(), usage }), ["stale"]],
  }
  for (const [name, [result, ledger]] of Object.entries(results)) {
    const r = reviewRun()
    const order = JSON.parse(JSON.stringify(reviewPrepare({ pr: 50 }, r.io).order))
    r.s.spec.body = `${BODY}\nAlso for teams.`
    const before = r.writes.length
    const made = result(orderId(order))
    const res = reviewPublish(order, made === null ? null : JSON.stringify(made), r.io)
    const after = r.writes.slice(before)
    assert.deepEqual([res.outcome, res.sha], ["skipped", SHA1], name)
    assert.match(res.reason, /changed after the work started/, name)
    assert.deepEqual(after.filter(([m]) => m !== "LEDGER").map(([m, p, b]) => [m, p, b?.state]), [["POST", `statuses/${SHA1}`, "pending"]], name)
    assert.deepEqual(after.filter(([m]) => m === "LEDGER").map(([, e]) => e.outcome), ledger, name)
  }
})
