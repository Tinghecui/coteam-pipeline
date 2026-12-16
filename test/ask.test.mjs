// Questions about the code (labels.ask): the ask role answers them read-only, in a checkout
// of the base branch, once per label event. The pure parts (cli/core/asks.mjs), the role's
// three parts against a small fake, and the tick and the role together against an
// in-memory GitHub, as in e2e.test.mjs: the driver runs whatever the tick dispatched.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { askedBy, askKey, askText, checkRef, claimBody, planAsks, validateAsk, ASK_WORKFLOW } from "../cli/core/asks.mjs"
import { labeledEvents } from "../cli/core/authorize.mjs"
import { DEFAULTS, loadConfig } from "../cli/core/config.mjs"
import { orderId } from "../cli/core/handoff.mjs"
import { budget, countedRuns } from "../cli/core/ledger.mjs"
import { closesIssue, findMarks, mark, parseMark } from "../cli/core/marks.mjs"
import { main, TEXT as MAIN_TEXT } from "../cli/main.mjs"
import * as answerRole from "../cli/roles/answer.mjs"
import { agent as askAgent, prepare, publish, run as ask } from "../cli/roles/ask.mjs"
import { run as tick } from "../cli/roles/tick.mjs"

const HOME = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "")
const REPO = "acme/app"
const BOT = "coteam-pipeline[bot]"
const OWNER = "ann"
const MINUTE = 60000
const SHA = "c0ffee".padEnd(40, "0")
// The real reference the card names: the engine's own code, served as this repository's.
const POLICY = readFileSync(`${HOME}/cli/core/policy.mjs`, "utf8")
const SNIPPET = 'export const ALWAYS_FORBIDDEN = [".github/**", ".coteam/**"]'
const REF = { path: "cli/core/policy.mjs", start: 30, end: 33, snippet: SNIPPET }
const clone = (v) => (v === undefined ? v : structuredClone(v))
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")

const config = (over = {}) =>
  structuredClone({
    ...DEFAULTS,
    mode: "on",
    owners: [OWNER],
    board: false,
    ...over,
    labels: { ...DEFAULTS.labels, ask: "question", ...over.labels },
    authorize: { ...DEFAULTS.authorize, ...over.authorize },
    limits: { ...DEFAULTS.limits, ...over.limits },
  })
// authorize.ask.people
const people = (...logins) => ({ authorize: { ask: { people: logins } } })

const goodOutput = (over = {}) => ({
  answer: "Nothing under .github/ or .coteam/ can be changed by the agent, whatever the config says.",
  facts: [{ text: "The engine always forbids .github/** and .coteam/**.", refs: [REF] }],
  inferences: [],
  unverified: [],
  missing: "",
  ...over,
})

// ---------- the pure parts ----------

// A REST issue event, and who asked as askedBy reads the events (core/authorize.mjs underneath).
const ev = (id, event, name, login, at, type = "User") => ({ id, event, label: { name }, actor: login ? { login, type } : null, created_at: at })
const asked = (events, over = {}) => askedBy(config(over), { labels: ["question"], labeled: events === null ? null : labeledEvents(events, ["question"]) }, [BOT, "helper"])

test("askedBy: the newest labeled event of the ask label counts, with its id, who and when; a record that does not say counts for nothing", () => {
  const events = [ev(1, "labeled", "question", "ann", "2026-12-16T09:00:00Z"), ev(2, "labeled", "bug", "bob", "2026-12-16T09:01:00Z"), ev(3, "unlabeled", "question", "ann", "2026-12-16T09:02:00Z"), ev(4, "labeled", "question", "ann", "2026-12-16T09:03:00Z")]
  assert.deepEqual(asked(events), { ok: true, event: { id: 4, label: "question", by: "ann", at: "2026-12-16T09:03:00Z" } })
  // the newest one is what counts: put on again by someone else, the owner's earlier event does not
  assert.match(asked([...events, ev(5, "labeled", "question", "bob", "2026-12-16T09:04:00Z")]).reason, /@bob, who may not ask/)
  assert.match(asked(events.slice(1, 3)).reason, /no record of who put the "question" label on/)
  assert.match(asked([ev(5, "labeled", "question", "", "2026-12-16T09:00:00Z")]).reason, /incomplete/)
  assert.match(asked([ev(undefined, "labeled", "question", "ann", "2026-12-16T09:00:00Z")]).reason, /incomplete/)
  assert.match(asked([ev(6, "labeled", "question", "ann", "")]).reason, /incomplete/)
  assert.match(asked(null).reason, /who put the question label on could not be read/)
})

test("askedBy: an owner, or a login of authorize.ask.people; with that list empty only an owner; never a bot", () => {
  const by = (login, over = {}, type = "User") => asked([ev(7, "labeled", "question", login, "2026-12-16T09:00:00Z", type)], over)
  assert.equal(by("Ann").ok, true)
  assert.match(by("bob").reason, /the "question" label was put on by @bob, who may not ask/)
  assert.equal(by("bob", people("Bob")).ok, true)
  assert.match(by("").reason, /incomplete/)
  assert.match(by(BOT, { owners: [BOT] }).reason, /a bot/)
  assert.match(by("helper", { owners: ["helper"] }).reason, /a bot/)
  assert.match(by("ci-helper", { owners: ["ci-helper"] }, "Bot").reason, /a bot/)
  // a work label's people are not the ask label's
  assert.equal(by("bob", { authorize: { work: { strict: true, people: ["bob"] } } }).ok, false)
})

test("references: a real one checks out; a missing file, lines out of range, a wrong snippet or a path out of the repository does not", () => {
  const read = (p) => (p === "cli/core/policy.mjs" ? POLICY : null)
  assert.deepEqual(checkRef(REF, read), { ok: true, path: "cli/core/policy.mjs", start: 30, end: 33 })
  assert.equal(checkRef({ ...REF, path: "./cli/core/policy.mjs" }, read).ok, true)
  const lines = POLICY.split("\n").length - 1
  const why = (r) => checkRef({ ...REF, ...r }, read).why
  assert.match(why({ path: "cli/core/nope.mjs" }), /no such file/)
  assert.match(why({ start: lines + 1, end: lines + 3 }), new RegExp(`the file has ${lines} lines`))
  assert.match(why({ snippet: "export const NEVER_FORBIDDEN" }), /not in those lines/)
  assert.match(why({ start: 20, end: 25 }), /not in those lines/)
  for (const path of ["../etc/passwd", "/etc/passwd", "cli\\core\\policy.mjs", "cli/../cli/core/policy.mjs", "", "cli/`x`.mjs"]) assert.match(why({ path }), /not a file of the repository/, path)
  assert.match(why({ start: 33, end: 30 }), /not a range/)
  assert.match(why({ start: 0, end: 3 }), /not a range/)
  assert.match(why({ start: 1, end: 200 }), /at most \d+ lines/)
  assert.match(why({ snippet: " " }), /no text was quoted/)
})

test("validateAsk: fields of the wrong kind are dropped, an empty answer is refused", () => {
  assert.match(validateAsk(null).invalid, /no answer/)
  assert.match(validateAsk({ answer: " ", facts: [], inferences: [], unverified: [], missing: "" }).invalid, /empty/)
  const v = validateAsk({ answer: "Yes.", facts: [{ text: "x", refs: [REF, "nope"] }, { text: "" }, "nope"], inferences: "nope", unverified: ["a", 3, ""], missing: 5 })
  assert.deepEqual(v, { answer: "Yes.", facts: [{ text: "x", refs: [REF] }], inferences: [], unverified: ["a"], missing: "" })
  assert.deepEqual(validateAsk({ answer: "", facts: [], inferences: [], unverified: [], missing: "Which page do you mean?" }).missing, "Which page do you mean?")
})

test("askText: what the agent wrote can carry no mark, no closing keyword and no mention", () => {
  const t = askText(`Done. fixes #3, Closes acme/app#4 <!-- pipeline-ask {"issue":1} --> ask @bob`)
  assert.ok(!t.includes("<!--"), t)
  assert.equal(closesIssue(t, 3), false)
  assert.ok(!/closes acme\/app#4/i.test(t), t)
  assert.ok(t.includes("@\u200bbob"), t)
})

test("planAsks: off without labels.ask; an issue that is also work, a label by someone not allowed, an answered event, or the daily limit: nothing dispatched", () => {
  const at = "2026-12-16T09:00:00Z"
  const now = new Date("2026-12-16T09:05:00Z")
  const labeled = (id, by) => [{ id, label: "question", by, bot: false, at }]
  const q = (n, over = {}) => ({ number: n, title: `Q ${n}`, labels: ["question"], repo: REPO, labeled: labeled(100 + n, OWNER), comments: [], ...over })
  const state = (asks, over = {}) => ({ asks, ledger: [], maintainers: [], markAuthors: [BOT], ...over })
  const p = planAsks(state([q(1)]), config(), now)
  assert.deepEqual(p.dispatch.map((d) => [d.issue, d.event, d.by]), [[1, 101, OWNER]])
  const [claim, dispatch] = p.dispatch[0].actions
  assert.deepEqual([claim.do, claim.on, parseMark("ask", claim.body)], ["comment", 1, { repo: REPO, issue: 1, event: 101 }])
  assert.deepEqual(dispatch, { do: "dispatch", workflow: ASK_WORKFLOW, inputs: { issue: "1", event: "101" } })

  assert.deepEqual(planAsks(state([q(1)]), config({ labels: { ask: "" } }), now), { dispatch: [], notes: [] })
  const both = planAsks(state([q(1, { labels: ["question", "pipeline"] })]), config(), now)
  assert.deepEqual(both.dispatch, [])
  assert.match(both.notes.join("\n"), /#1 carries both "question" and a work label/)
  const stranger = planAsks(state([q(1, { labeled: labeled(101, "mallory") })]), config(), now)
  assert.deepEqual(stranger.dispatch, [])
  assert.match(stranger.notes.join("\n"), /#1 .*@mallory, who may not ask/)
  assert.equal(planAsks(state([q(1, { labeled: labeled(101, "mallory") })]), config(people("mallory")), now).dispatch.length, 1)
  assert.match(planAsks(state([q(1, { labeled: null })]), config(), now).notes.join("\n"), /could not be read/)
  const claimed = { id: 9, body: mark("ask", { repo: REPO, issue: 1, event: 101 }), created_at: at, user: { login: BOT } }
  assert.deepEqual(planAsks(state([q(1, { comments: [claimed] })]), config(), now).dispatch, [])
  // a mark typed by somebody else keeps nothing from being answered
  assert.equal(planAsks(state([q(1, { comments: [{ ...claimed, user: { login: "mallory" } }] })]), config(), now).dispatch.length, 1)
  const spent = [{ at, role: "reviewer", outcome: "approve", usd: 31, turns: 1 }]
  const held = planAsks(state([q(1)], { ledger: spent }), config(), now)
  assert.deepEqual(held.dispatch, [])
  assert.match(held.notes.join("\n"), /#1 waits/)
  assert.equal(planAsks(state([1, 2, 3, 4, 5].map((n) => q(n))), config(), now).dispatch.length, 3)
})

test("config: labels.ask and authorize.ask.people load and are off by default; a label used twice, people that is not a list, no owners, or people without the label are refused", () => {
  const base = loadConfig("version: 1\n")
  assert.equal(base.labels.ask, "")
  assert.deepEqual(base.authorize.ask, { people: [] })
  const on = loadConfig("version: 1\nowners: [ann]\nlabels:\n  ask: question\nauthorize:\n  ask:\n    people: [bob]\n")
  assert.deepEqual([on.labels.ask, on.authorize.ask.people, on.authorize.work], ["question", ["bob"], { strict: false, people: [] }])
  assert.throws(() => loadConfig('version: 1\nowners: [ann]\nlabels:\n  ask: "pipeline"\n'), /labels\.ask: "pipeline" is already used by labels\.work/)
  assert.throws(() => loadConfig("version: 1\nowners: [ann]\nlabels:\n  ask: question\nauthorize:\n  ask:\n    people: bob\n"), /authorize\.ask\.people/)
  assert.throws(() => loadConfig("version: 1\nlabels:\n  ask: question\n"), /labels\.ask: .*owners is empty/)
  assert.throws(() => loadConfig("version: 1\nowners: [ann]\nauthorize:\n  ask:\n    people: [bob]\n"), /authorize\.ask\.people: .*labels\.ask/)
  // the key this used to have is gone
  assert.throws(() => loadConfig("version: 1\nask:\n  allow: [bob]\n"), /unknown key "ask"/)
})

test("ledger: an ask run counts towards the day's runs and never against an issue's executor runs", () => {
  const now = new Date("2026-12-16T12:00:00Z")
  const entries = [{ at: "2026-12-16T10:00:00Z", role: "ask", issue: 5, outcome: "answered", usd: 0.5, turns: 3 }]
  assert.equal(budget(entries, { issue: -1, limits: { ...DEFAULTS.limits, daily_runs: 1 }, now }).ok, false)
  assert.deepEqual(countedRuns(entries, { issue: 5 }), [])
})

// ---------- the role, against a small fake ----------

// rival: a comment another run posts at the same moment as this one's first comment.
function fake({ cfg = config(), labeledBy = OWNER, comments, output = goodOutput(), ledger = [], ledgerBroken = false, issue = {}, rival = null } = {}) {
  const calls = { writes: [], agent: [], git: [], ledger: [], log: [] }
  const claim = { id: 700, body: mark("ask", { repo: REPO, issue: 5, event: 77 }), created_at: "2026-12-16T09:00:05Z", updated_at: "2026-12-16T09:00:05Z", user: { login: BOT } }
  const state = {
    issue: { number: 5, title: "Can the agent change the workflows?", body: "Asking before we hand it work.", state: "open", labels: [{ name: "question" }], user: { login: "carol" }, ...issue },
    events: [{ id: 77, event: "labeled", label: { name: "question" }, actor: { login: labeledBy }, created_at: "2026-12-16T09:00:00Z" }],
    comments: comments ?? [claim],
  }
  const gh = {
    repo: REPO,
    get(path) {
      if (path === "issues/5") return clone(state.issue)
      if (path === "commits/main") return { sha: SHA }
      const m = /^contents\/(.+)\?ref=(\w+)$/.exec(path)
      if (m && m[2] === SHA && decodeURIComponent(m[1]) === "cli/core/policy.mjs") return { type: "file", encoding: "base64", content: Buffer.from(POLICY).toString("base64") }
      throw new Error(`gh api failed (1): HTTP 404 Not Found (${path})`)
    },
    list(path) {
      if (path === "issues/5/comments?per_page=100") return clone(state.comments)
      if (path === "issues/5/events?per_page=100") return clone(state.events)
      throw new Error(`unexpected LIST ${path}`)
    },
    post(path, body) {
      calls.writes.push(["POST", path, body])
      if (rival && !state.comments.includes(rival)) state.comments.push(rival)
      const c = { id: 800 + calls.writes.length, body: body.body, created_at: "2026-12-16T09:01:00Z", updated_at: "2026-12-16T09:01:00Z", user: { login: BOT } }
      state.comments.push(c)
      return c
    },
    patch(path, body) {
      calls.writes.push(["PATCH", path, body])
      const c = state.comments.find((x) => `issues/comments/${x.id}` === path)
      if (!c) throw new Error(`gh api failed (1): HTTP 404 (${path})`)
      c.body = body.body
      return c
    },
  }
  const io = {
    config: cfg,
    env: { GITHUB_RUN_ID: "77", GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: "https://github.test" },
    now: () => new Date("2026-12-16T09:02:00Z"),
    log: (l) => calls.log.push(l),
    gh,
    makeGit: ({ cwd }) => {
      const git = (args) => {
        calls.git.push([cwd, ...args].join(" "))
        return ""
      }
      return { url: `https://github.test/${REPO}.git`, cwd, git, remote: git, try: git, tryRemote: git }
    },
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), mkdtemp: (prefix) => `/tmp/${prefix}x1` },
    nonce: () => "n0nce",
    agent: async (opts) => {
      calls.agent.push(opts)
      return { ok: true, rc: 0, output, usage: { turns: 4, usd: 0.07, models: ["m-review"] } }
    },
    ledger: {
      read: () => {
        if (ledgerBroken) throw new Error("ledger: fetch failed")
        return ledger
      },
      append: (e) => calls.ledger.push(e),
    },
    home: HOME,
    botLogin: BOT,
  }
  return { io, calls, state }
}
const answers = (state) => findMarks("ask", state.comments, { authors: [BOT] }).filter((m) => m.outcome === "answered")
// The claim of the run that took the question (not the tick's reservation), as GitHub has it now.
const claimed = (state) => state.comments.find((c) => parseMark("ask", c.body)?.run)

test("ask: read-only, in a checkout of the base commit of its own; the claim becomes the answer with checked references; the run is in the ledger as ask", async () => {
  const f = fake()
  const res = await ask({ issue: 5, event: 77 }, f.io)
  assert.equal(res.outcome, "answered", JSON.stringify(res))
  const [call] = f.calls.agent
  assert.deepEqual([call.tag, call.tools, call.cwd], ["ask", "readonly", "/tmp/pipeline-ask-x1"])
  assert.deepEqual(f.calls.git, ["/tmp/pipeline-ask-x1 init -q", `/tmp/pipeline-ask-x1 fetch -q --no-tags --depth=200 https://github.test/${REPO}.git +${SHA}:refs/pipeline/ask`, "/tmp/pipeline-ask-x1 checkout -q --detach refs/pipeline/ask"])
  assert.match(call.prompt, /<<<QUESTION-n0nce\nTitle: Can the agent change the workflows\?\n\nAsking before we hand it work\.\nQUESTION-n0nce>>>/)
  assert.match(call.prompt, new RegExp(`commit ${SHA.slice(0, 12)}`))
  assert.deepEqual(JSON.parse(call.schema).required.toSorted(), ["answer", "facts", "inferences", "missing", "unverified"])
  // two writes: the run's own claim next to the tick's reservation, then that claim becomes the answer
  assert.deepEqual(f.calls.writes.map((w) => [w[0], w[1]]), [["POST", "issues/5/comments"], ["PATCH", "issues/comments/801"]])
  assert.deepEqual(parseMark("ask", f.state.comments[0].body), { repo: REPO, issue: 5, event: 77 })
  const body = claimed(f.state).body
  assert.deepEqual(parseMark("ask", body), { repo: REPO, issue: 5, event: 77, run: "77", outcome: "answered" })
  assert.ok(body.includes(`(https://github.test/${REPO}/blob/${SHA}/cli/core/policy.mjs#L30-L33)`), body)
  assert.match(body, /The engine always forbids/)
  assert.deepEqual([f.calls.ledger.length, f.calls.ledger[0].role, f.calls.ledger[0].issue, f.calls.ledger[0].outcome, f.calls.ledger[0].usd], [1, "ask", 5, "answered", 0.07])
})

test("ask: a fact whose reference does not check out is published as not verified, never as a fact", async () => {
  const bad = (over) => ({ text: `claim ${JSON.stringify(over)}`, refs: [{ ...REF, ...over }] })
  const output = goodOutput({ facts: [{ text: "Real.", refs: [REF] }, bad({ path: "cli/core/gone.mjs" }), bad({ start: 9000, end: 9001 }), bad({ snippet: "rm -rf /" }), { text: "No place named.", refs: [] }] })
  const f = fake({ output })
  await ask({ issue: 5, event: 77 }, f.io)
  const body = claimed(f.state).body
  const [facts, rest] = body.split(/\*\*Not verified:\*\*/)
  assert.ok(rest, body)
  assert.match(facts, /Real\./)
  for (const t of ["gone.mjs", "9000", "rm -rf", "No place named"]) {
    assert.ok(!facts.includes(t), `${t} is published as a fact`)
    assert.ok(rest.includes(t), `${t} is not listed as not verified`)
  }
  assert.equal((body.match(/\/blob\//g) || []).length, 1)
})

test("ask: a result for another order, a second publish, an exhausted budget or an unreadable ledger: no second answer, no agent", async () => {
  // a result made for another order
  let f = fake()
  let first = prepare({ issue: 5, event: 77 }, f.io)
  let order = JSON.parse(JSON.stringify(first.order))
  const result = (o) => JSON.stringify({ v: 1, order: orderId(o), rc: 0, output: goodOutput(), usage: { turns: 4, usd: 0.07, models: ["m"] } })
  let res = publish(order, result({ ...order, sha: "f".repeat(40) }), f.io)
  assert.equal(res.outcome, "failed")
  assert.deepEqual(answers(f.state), [])
  assert.equal(parseMark("ask", claimed(f.state).body).outcome, "failed")

  // the same result published twice: one answer
  f = fake()
  order = JSON.parse(JSON.stringify(prepare({ issue: 5, event: 77 }, f.io).order))
  assert.equal(publish(order, result(order), f.io).outcome, "answered")
  res = publish(order, result(order), f.io)
  assert.equal(res.outcome, "skipped")
  assert.equal(answers(f.state).length, 1)
  assert.deepEqual(f.calls.writes.map((w) => w[0]), ["POST", "PATCH"])
  assert.deepEqual(f.calls.ledger.map((e) => e.outcome), ["answered", "stale"])

  // the day's limit is used up / the ledger cannot be read
  for (const o of [{ ledger: [{ at: "2026-12-16T08:00:00Z", role: "executor", outcome: "pr", usd: 40 }] }, { ledgerBroken: true }]) {
    f = fake(o)
    res = await ask({ issue: 5, event: 77 }, f.io)
    assert.equal(res.outcome, "failed", JSON.stringify(o))
    assert.deepEqual([f.calls.agent.length, f.calls.git.length], [0, 0])
    assert.deepEqual(answers(f.state), [])
    assert.match(claimed(f.state).body, o.ledgerBroken ? /ledger could not be read/ : /daily/)
  }
})

test("ask: a question edited, closed, unlabelled, labelled again or no longer authorized while it was answered: the answer is not posted, the run is in the ledger", async () => {
  const changes = [
    [(s) => (s.issue.body = "Something else now."), /edited meanwhile/],
    [(s) => (s.issue.state = "closed"), /closed meanwhile/],
    [(s) => (s.issue.labels = []), /taken off meanwhile/],
    [(s) => s.events.push({ id: 78, event: "labeled", label: { name: "question" }, actor: { login: OWNER }, created_at: "2026-12-16T09:01:30Z" }), /put on again meanwhile/],
    // the owner who asked is not an owner any more (the config the publishing job reads)
    [(s, io) => (io.config = config({ owners: ["zed"] })), /@ann, who may not ask/],
    [(s, io) => (io.gh.list = (p) => (/events/.test(p) ? assert.fail("events unreadable") : s.comments)), /could not be read/],
  ]
  for (const [change, why] of changes) {
    const f = fake()
    const order = JSON.parse(JSON.stringify(prepare({ issue: 5, event: 77 }, f.io).order))
    change(f.state, f.io)
    const res = publish(order, JSON.stringify({ v: 1, order: orderId(order), rc: 0, output: goodOutput(), usage: { turns: 4, usd: 0.07, models: ["m"] } }), f.io)
    assert.equal(res.outcome, "skipped", String(why))
    assert.match(res.reason, why)
    assert.deepEqual(answers(f.state), [])
    assert.equal(parseMark("ask", claimed(f.state).body).outcome, "skipped")
    assert.deepEqual(f.calls.ledger.map((e) => [e.outcome, e.usd]), [["stale", 0.07]])
  }
})

test("ask: a work label put on while the question was answered: publish refuses it as prepare would, the run is in the ledger", () => {
  const f = fake()
  const order = JSON.parse(JSON.stringify(prepare({ issue: 5, event: 77 }, f.io).order))
  f.state.issue.labels.push({ name: "pipeline" })
  const res = publish(order, JSON.stringify({ v: 1, order: orderId(order), rc: 0, output: goodOutput(), usage: { turns: 4, usd: 0.07, models: ["m"] } }), f.io)
  assert.deepEqual([res.outcome, res.reason], ["skipped", "a work label was put on meanwhile"])
  assert.deepEqual(answers(f.state), [])
  assert.equal(parseMark("ask", claimed(f.state).body).outcome, "skipped")
  assert.deepEqual(f.calls.ledger.map((e) => [e.outcome, e.usd]), [["stale", 0.07]])
  // what prepare says of the issue as it is now
  assert.match(prepare({ issue: 5, event: 77 }, fake({ issue: { labels: [{ name: "question" }, { name: "pipeline" }] } }).io).result.reason, /both "question" and a work label/)
})

test("ask: a run the agent ran for and whose answer was not posted counts towards limits.daily_runs; with that limit at one, the next question waits", async () => {
  const f = fake()
  const order = JSON.parse(JSON.stringify(prepare({ issue: 5, event: 77 }, f.io).order))
  f.state.issue.body = "Something else now."
  const res = publish(order, JSON.stringify({ v: 1, order: orderId(order), rc: 0, output: goodOutput(), usage: { turns: 4, usd: 0.07, models: ["m"] } }), f.io)
  assert.equal(res.outcome, "skipped")
  const [line] = f.calls.ledger
  assert.deepEqual([line.role, line.outcome, line.turns, line.usd], ["ask", "stale", 4, 0.07])
  const limits = { ...DEFAULTS.limits, daily_runs: 1 }
  assert.deepEqual(budget([line], { issue: -1, limits, now: new Date("2026-12-16T09:05:00Z") }).runsToday, 1)
  const g = fake({ cfg: config({ limits: { daily_runs: 1 } }), ledger: [line] })
  const next = await ask({ issue: 5, event: 77 }, g.io)
  assert.deepEqual([next.outcome, g.calls.agent.length], ["failed", 0])
  assert.match(next.reason, /daily/)
})

test("ask: nothing is read for a label put on by someone not allowed, an older label event, a question answered already, an issue that is also work, or with labels.ask unset", async () => {
  const answered = { id: 701, body: `${mark("ask", { repo: REPO, issue: 5, event: 77, outcome: "answered" })}\nIt is.`, created_at: "2026-12-16T09:01:00Z", updated_at: "2026-12-16T09:01:00Z", user: { login: BOT } }
  const cases = [
    [{ labeledBy: "mallory" }, 77, /@mallory, who may not ask/],
    [{ labeledBy: "mallory", cfg: config({ authorize: { work: { strict: true, people: ["mallory"] } } }) }, 77, /@mallory, who may not ask/],
    [{}, 76, /not the newest/],
    [{ comments: [answered] }, 77, /answered already/],
    [{ issue: { labels: [{ name: "question" }, { name: "pipeline" }] } }, 77, /both "question" and a work label/],
    [{ cfg: config({ labels: { ask: "" } }) }, 77, /labels\.ask is not set/],
    [{ issue: { state: "closed" } }, 77, /#5 is closed/],
  ]
  for (const [o, event, why] of cases) {
    const f = fake(o)
    const res = await ask({ issue: 5, event }, f.io)
    assert.equal(res.outcome, "skipped", JSON.stringify(o))
    assert.match(res.reason, why)
    assert.deepEqual([f.calls.agent, f.calls.writes, f.calls.ledger], [[], [], []])
  }
})

test("ask: started by hand, without the tick's claim, it claims first and reads the claim back", async () => {
  const f = fake({ comments: [] })
  const res = await ask({ issue: 5, event: 77 }, f.io)
  assert.equal(res.outcome, "answered")
  assert.deepEqual(f.calls.writes.map((w) => w[0]), ["POST", "PATCH"])
  assert.equal(f.state.comments.length, 1)
  assert.equal(answers(f.state).length, 1)

  // another run claimed the same question a moment earlier: that one answers, this one stands down
  const rival = { id: 790, body: mark("ask", { repo: REPO, issue: 5, event: 77, run: "76" }), created_at: "2026-12-16T09:00:59Z", updated_at: "2026-12-16T09:00:59Z", user: { login: BOT } }
  const g = fake({ comments: [], rival })
  const lost = await ask({ issue: 5, event: 77 }, g.io)
  assert.deepEqual([lost.outcome, lost.reason], ["skipped", "another run took this question first"])
  assert.deepEqual([g.calls.agent, g.calls.ledger], [[], []])
  // its own claim is let go, with no outcome: the question is settled on the earlier claim
  assert.deepEqual(parseMark("ask", g.state.comments.find((c) => c.id !== 790).body), { repo: REPO, issue: 5, event: 77, run: "77", released: true })
  assert.equal(parseMark("ask", rival.body).outcome, undefined)
})

// The same GitHub, seen from another workflow run.
const runAs = (io, id) => ({ ...io, env: { ...io.env, GITHUB_RUN_ID: id } })
const paidResult = (o) => JSON.stringify({ v: 1, order: orderId(o), rc: 0, output: goodOutput(), usage: { turns: 4, usd: 0.07, models: ["m"] } })

test("ask: one label event has one run that answers it: after the tick's reservation, or one after another by hand, the first run's claim holds and the next run stops before the agent", () => {
  for (const comments of [undefined, []]) {
    const f = fake({ comments })
    const a = prepare({ issue: 5, event: 77 }, runAs(f.io, "301"))
    const writes = f.calls.writes.length
    const b = prepare({ issue: 5, event: 77 }, runAs(f.io, "302"))
    assert.deepEqual([a.go, b.go], [true, false], JSON.stringify(comments))
    assert.equal(b.result.reason, "another run took this question first")
    assert.equal(f.calls.writes.length, writes, "the second run wrote nothing")
    // the claim the first run answers on is its own, and says so
    assert.deepEqual(parseMark("ask", f.state.comments.find((c) => c.id === a.order.claim).body), { repo: REPO, issue: 5, event: 77, run: "301" })
  }
})

test("ask: the tick's reservation is taken by one run only, when two take it at the same moment", async () => {
  const f = fake()
  let b = null
  const ioA = runAs(f.io, "301")
  const post = ioA.gh.post
  // run B reads, claims and reads back between run A's read and run A's claim
  const racing = { ...ioA, gh: { ...ioA.gh, post: (path, body) => ((b ??= prepare({ issue: 5, event: 77 }, runAs(f.io, "302"))), post(path, body)) } }
  const a = prepare({ issue: 5, event: 77 }, racing)
  assert.deepEqual([a.go, b.go], [false, true])
  const order = JSON.parse(JSON.stringify(b.order))
  assert.equal(publish(order, paidResult(order), runAs(f.io, "302")).outcome, "answered")
  assert.equal(answers(f.state).length, 1)
  assert.deepEqual(answers(f.state).map((m) => [m.id, m.run]), [[order.claim, "302"]])
})

test("ask: publish writes nothing over a claim that is not this run's, or that is settled already: a late job with no result leaves the answer as it is", () => {
  const f = fake()
  const io = runAs(f.io, "301")
  const order = JSON.parse(JSON.stringify(prepare({ issue: 5, event: 77 }, io).order))
  assert.equal(publish(order, paidResult(order), io).outcome, "answered")
  const before = JSON.stringify(f.state.comments)
  const writes = f.calls.writes.length
  // the same order published again with nothing (a re-run whose result is gone)
  const late = publish(order, null, io)
  assert.equal(late.outcome, "skipped")
  // an order pointing at a claim that is not this run's: the tick's reservation
  const other = publish({ ...order, claim: 700 }, null, io)
  assert.equal(other.outcome, "skipped")
  assert.equal(f.calls.writes.length, writes)
  assert.equal(JSON.stringify(f.state.comments), before)
  assert.equal(answers(f.state).length, 1)
})

test("the answerer still reads in an empty directory, with no checkout", async () => {
  const seen = []
  const io = {
    config: config({ answers: { agent: true, apply_after_minutes: 15 } }),
    log: () => {},
    proc: { run: () => ({ rc: 0 }) },
    fs: { read: (p) => readFileSync(p, "utf8"), mkdtemp: (prefix) => `/tmp/${prefix}y` },
    agent: async (o) => (seen.push(o), { rc: 0, output: null, usage: null }),
    makeGit: () => assert.fail("the answerer checked something out"),
    home: HOME,
  }
  await answerRole.agent({ v: 1, role: "answer", cli: "claude", prompt: "p" }, io)
  assert.equal(seen[0].cwd, "/tmp/pipeline-answer-y")
})

test("main: ask is a command of its own, with the issue and the label event, in one process or in three parts", async () => {
  const lines = []
  const ctx = { out: (s) => lines.push(s), err: (s) => lines.push(s), env: {}, cwd: HOME }
  for (const argv of [["ask"], ["ask", "--issue", "5"], ["ask", "prepare", "--event", "77"]]) {
    lines.length = 0
    assert.equal(await main(argv, ctx), 1)
    assert.match(lines.join("\n"), /ask needs --issue N --event ID/, argv.join(" "))
  }
  lines.length = 0
  assert.equal(await main(["ask", "--issue", "5", "--event", "77"], ctx), 1)
  assert.match(lines.join("\n"), /GITHUB_REPOSITORY must be set/)
  assert.match(MAIN_TEXT.usage, /^ {2}ask --issue N --event ID \[--dry\]$/m)
  assert.match(MAIN_TEXT.usage, /fix\|review\|answer\|ask prepare/)
})

// ---------- the tick and the role on one in-memory GitHub ----------

function world({ cfg = config(), start = "2026-12-16T09:00:00Z" } = {}) {
  let clock = Date.parse(start)
  let nextNumber = 1
  let nextId = 1000
  let nextEvent = 5000
  let nextRun = 300
  const now = () => iso(clock)
  const w = {
    cfg,
    issues: new Map(),
    comments: new Map(),
    events: new Map(),
    runs: [],
    ledger: [],
    git: [],
    calls: [],
    roleRuns: [],
    ticks: [],
    logs: [],
    script: () => ({ output: goodOutput() }),
    advance: (ms) => {
      clock += ms
    },
  }
  const thread = (n) => {
    if (!w.comments.has(n)) w.comments.set(n, [])
    return w.comments.get(n)
  }
  const labelNames = (i) => i.labels.map((l) => l.name)
  const need = (n) => {
    const i = w.issues.get(Number(n))
    if (!i) throw new Error(`gh api failed (1): HTTP 404 Not Found (issue ${n})`)
    return i
  }
  const event = (n, kind, name, login) => {
    if (!w.events.has(n)) w.events.set(n, [])
    w.events.get(n).push({ id: nextEvent++, event: kind, label: { name }, actor: { login }, created_at: now() })
  }
  const ghAs = (login) => {
    const read = (path) => {
      const [p, query = ""] = String(path).split("?")
      const q = new URLSearchParams(query)
      let m
      if (p === "issues") return [...w.issues.values()].filter((i) => i.state === (q.get("state") || "open") && (!q.get("labels") || labelNames(i).includes(q.get("labels"))))
      if ((m = /^issues\/(\d+)$/.exec(p))) return need(m[1])
      if ((m = /^issues\/(\d+)\/comments$/.exec(p))) return thread(Number(m[1]))
      if ((m = /^issues\/(\d+)\/events$/.exec(p))) return w.events.get(Number(m[1])) || []
      if (p === "pulls") return []
      if ((m = /^actions\/workflows\/([\w.-]+)\/runs$/.exec(p))) return { workflow_runs: w.runs.filter((r) => r.workflow === m[1]).toReversed() }
      if (p === `commits/${cfg.base}`) return { sha: SHA }
      if ((m = /^contents\/(.+)$/.exec(p)) && q.get("ref") === SHA && decodeURIComponent(m[1]) === "cli/core/policy.mjs") return { type: "file", encoding: "base64", content: Buffer.from(POLICY).toString("base64") }
      if (p === "/user") return { login }
      throw new Error(`gh api failed (1): HTTP 404 Not Found (${path})`)
    }
    return {
      repo: REPO,
      get: (path) => clone(read(path)),
      list: (path) => clone(read(path)),
      post(path, body) {
        let m
        if ((m = /^issues\/(\d+)\/comments$/.exec(path))) {
          need(m[1])
          const c = { id: nextId++, body: String(body.body), created_at: now(), updated_at: now(), user: { login } }
          thread(Number(m[1])).push(c)
          return clone(c)
        }
        if (path === "issues") {
          const i = { number: nextNumber++, title: body.title, body: body.body || "", state: "open", labels: [], user: { login }, created_at: now(), updated_at: now() }
          w.issues.set(i.number, i)
          for (const name of body.labels || []) {
            i.labels.push({ name })
            event(i.number, "labeled", name, login)
          }
          return clone(i)
        }
        if ((m = /^issues\/(\d+)\/labels$/.exec(path))) {
          const i = need(m[1])
          for (const name of body.labels) {
            if (labelNames(i).includes(name)) continue
            i.labels.push({ name })
            event(i.number, "labeled", name, login)
          }
          return clone(i.labels)
        }
        throw new Error(`fake GitHub: no route for POST ${path}`)
      },
      patch(path, body) {
        const m = /^issues\/comments\/(\d+)$/.exec(path)
        if (!m) throw new Error(`fake GitHub: no route for PATCH ${path}`)
        for (const list of w.comments.values())
          for (const c of list)
            if (c.id === Number(m[1])) {
              if (c.user.login !== login) throw new Error("gh api failed (1): HTTP 403 not the author")
              Object.assign(c, { body: body.body, updated_at: now() })
              return clone(c)
            }
        throw new Error(`gh api failed (1): HTTP 404 (comment ${m[1]})`)
      },
      del(path) {
        const m = /^issues\/(\d+)\/labels\/(.+)$/.exec(path)
        if (!m) throw new Error(`fake GitHub: no route for DELETE ${path}`)
        const i = need(m[1])
        const name = decodeURIComponent(m[2])
        i.labels = i.labels.filter((l) => l.name !== name)
        event(i.number, "unlabeled", name, login)
      },
      dispatch(workflow, ref, inputs = {}) {
        if (workflow !== ASK_WORKFLOW) throw new Error(`fake GitHub: only the ask workflow may be started here, not ${workflow}`)
        if (ref !== cfg.base) throw new Error(`gh api failed (1): HTTP 422 no ref ${ref}`)
        assert.deepEqual(Object.keys(inputs).toSorted(), ["event", "issue"])
        w.runs.push({ id: nextRun++, workflow, status: "queued", conclusion: null, created_at: now(), display_title: workflow, inputs: { ...inputs } })
      },
    }
  }
  w.gh = ghAs(BOT)
  w.as = (login) => {
    const gh = ghAs(login)
    return {
      open: (title, body, labels = []) => gh.post("issues", { title, body, labels }).number,
      comment: (n, body) => gh.post(`issues/${n}/comments`, { body }),
      edit: (id, body) => gh.patch(`issues/comments/${id}`, { body }),
      label: (n, name) => gh.post(`issues/${n}/labels`, { labels: [name] }),
      unlabel: (n, name) => gh.del(`issues/${n}/labels/${encodeURIComponent(name)}`),
    }
  }
  const makeGit = ({ cwd }) => {
    const git = (args) => {
      const a = args.join(" ")
      w.git.push(a)
      if (/^(init -q|checkout -q --detach refs\/pipeline\/ask)$/.test(a)) return ""
      if (a.startsWith("fetch ") && a.endsWith(`+${SHA}:refs/pipeline/ask`)) return ""
      throw new Error(`fake git: unexpected command: git ${a}`)
    }
    return { url: `https://github.test/${REPO}.git`, cwd, git, remote: git, try: git, tryRemote: git }
  }
  let tmp = 0
  w.io = (env = {}) => ({
    env: { GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: "https://github.test", ...env },
    now: () => new Date(clock),
    log: (line) => w.logs.push(line),
    gh: w.gh,
    makeGit,
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), write: () => {}, mkdtemp: (prefix) => `/tmp/${prefix}${++tmp}` },
    agent: async (o) => {
      w.calls.push(o)
      const r = w.script(o)
      return { ok: true, rc: 0, output: r.output, usage: { turns: 3, usd: 0.05, models: [o.model || "m-review"] } }
    },
    ledger: { read: () => clone(w.ledger), append: (e) => w.ledger.push(clone(e)) },
    nonce: () => "n0nce",
    home: HOME,
    config: cfg,
    botLogin: BOT,
  })
  // One round: the tick, then every run it queued, as the workflow would run it.
  w.round = async () => {
    const res = await tick({}, w.io({ GITHUB_RUN_ID: String(nextRun++) }))
    w.ticks.push(res)
    assert.deepEqual(res.failures, [], "the tick could not carry out its own plan")
    for (const r of w.runs.filter((x) => x.status === "queued")) {
      w.advance(MINUTE)
      Object.assign(r, { status: "in_progress", display_title: `pipeline-ask #${r.inputs.issue}` })
      const out = await ask({ issue: Number(r.inputs.issue), event: Number(r.inputs.event) }, w.io({ GITHUB_RUN_ID: String(r.id) }))
      w.roleRuns.push(out)
      Object.assign(r, { status: "completed", conclusion: out.ok ? "success" : "failure" })
    }
    w.advance(MINUTE)
    return res
  }
  w.mine = (n) => thread(n).filter((c) => c.user.login === BOT)
  w.notes = () => w.ticks.flatMap((t) => t.notes || [])
  w.fingerprint = () => JSON.stringify({ issues: [...w.issues.values()].map((i) => [i.number, i.state, labelNames(i)]), comments: [...w.comments.entries()], runs: w.runs.length, ledger: w.ledger.length })
  return w
}

test("in-memory GitHub: an owner's question gets one answer comment; no branch, no pull request, no decision item; more rounds add nothing", async () => {
  const w = world()
  const n = w.as("carol").open("Can the agent change the workflows?", "Asking before we hand it work.")
  w.as(OWNER).label(n, "question")
  await w.round()
  // the tick's reservation, then the claim of the run it dispatched, which became the answer
  const [queued, answer] = w.mine(n)
  assert.equal(w.mine(n).length, 2)
  const labeled = w.events.get(n).findLast((e) => e.event === "labeled")
  assert.deepEqual(parseMark("ask", queued.body), { repo: REPO, issue: n, event: labeled.id })
  assert.match(queued.body, /^Queued: the code is to be read/m)
  assert.deepEqual(parseMark("ask", answer.body), { repo: REPO, issue: n, event: labeled.id, run: String(w.runs[0].id), outcome: "answered" })
  assert.ok(answer.body.includes(`https://github.test/${REPO}/blob/${SHA}/cli/core/policy.mjs#L30-L33`), answer.body)
  assert.deepEqual(w.roleRuns.map((r) => r.outcome), ["answered"])
  assert.equal(w.calls.length, 1)
  assert.equal(w.calls[0].tools, "readonly")

  const before = w.fingerprint()
  for (let k = 0; k < 3; k++) await w.round()
  assert.equal(w.fingerprint(), before)
  assert.equal(w.calls.length, 1)
  assert.deepEqual(w.runs.map((r) => r.workflow), [ASK_WORKFLOW])

  // nothing else: no branch (no push, no fetch but the base commit), no pull request, no item, no executor run
  assert.ok(w.git.every((a) => /^(init -q|fetch .*\+c0ffee0+:refs\/pipeline\/ask|checkout -q --detach refs\/pipeline\/ask)$/.test(a)), w.git.join("\n"))
  assert.deepEqual([...w.issues.keys()], [n])
  assert.deepEqual(w.issues.get(n).labels.map((l) => l.name), ["question"])
  assert.deepEqual(w.ledger.map((e) => [e.role, e.issue, e.outcome]), [["ask", n, "answered"]])
  assert.equal(budget(w.ledger, { issue: -1, limits: w.cfg.limits, now: new Date(Date.parse(w.ledger[0].at)) }).runsToday, 1)
})

test("in-memory GitHub: a question labelled by someone not allowed is not answered; a login of authorize.ask.people is", async () => {
  let w = world()
  let n = w.as("mallory").open("What does the board do?", "Tell me.")
  w.as("mallory").label(n, "question")
  for (let k = 0; k < 2; k++) await w.round()
  assert.deepEqual([w.mine(n), w.runs, w.calls, w.ledger], [[], [], [], []])
  assert.match(w.notes().join("\n"), new RegExp(`#${n} .*@mallory, who may not ask`))

  w = world({ cfg: config(people("mallory")) })
  n = w.as("mallory").open("What does the board do?", "Tell me.")
  w.as("mallory").label(n, "question")
  await w.round()
  assert.equal(w.mine(n).length, 2)
  assert.equal(parseMark("ask", w.mine(n)[1].body).outcome, "answered")
})

test("in-memory GitHub: a follow-up is asked by putting the label on again; the first answer stays, the second sees it and the follow-up, not what came after the label", async () => {
  const w = world()
  const n = w.as("carol").open("Can the agent change the workflows?", "Asking before we hand it work.")
  w.as(OWNER).label(n, "question")
  await w.round()
  const answered = () => w.mine(n).filter((c) => parseMark("ask", c.body).outcome)
  const first = answered()[0].body
  const early = w.as("carol").comment(n, "Old remark, edited later.")
  w.as("carol").comment(n, "And what about .claude/?")
  w.advance(MINUTE)
  w.as(OWNER).unlabel(n, "question")
  w.as(OWNER).label(n, "question")
  w.advance(MINUTE)
  w.as("carol").comment(n, "Written after the label: not part of the question.")
  w.as("carol").edit(early.id, "Edited after the label: not part of the question either.")
  w.script = () => ({ output: goodOutput({ answer: "Not .claude/ by default either." }) })
  // dispatched in this round: the first question's reservation (no outcome of its own) does not hold it
  await w.round()
  const mine = answered()
  assert.equal(mine.length, 2)
  assert.equal(mine[0].body, first)
  assert.deepEqual(mine.map((c) => parseMark("ask", c.body).outcome), ["answered", "answered"])
  assert.notEqual(parseMark("ask", mine[0].body).event, parseMark("ask", mine[1].body).event)
  const prompt = w.calls[1].prompt
  assert.match(prompt, /And what about \.claude\/\?/)
  assert.match(prompt, /Nothing under \.github\/ or \.coteam\/ can be changed/)
  assert.ok(!/after the label/.test(prompt), prompt)
  assert.ok(!/<!-- pipeline-/.test(prompt))
  for (let k = 0; k < 2; k++) await w.round()
  assert.equal(w.calls.length, 2)
})

test("in-memory GitHub: past the day's limit nothing is dispatched or written, and the round says why", async () => {
  const w = world()
  w.ledger.push({ at: "2026-12-16T08:00:00Z", role: "executor", issue: 9, outcome: "pr", usd: 40, turns: 10 })
  const n = w.as("carol").open("Q", "Why?")
  w.as(OWNER).label(n, "question")
  await w.round()
  assert.deepEqual([w.mine(n), w.runs, w.calls], [[], [], []])
  assert.match(w.notes().join("\n"), new RegExp(`question in #${n} waits`))
})

// The io of a run whose first post lands only after `between` has run: another run's read, claim
// and read-back, or the tick's claim, falling between this run's read and its claim.
const racing = (io, between) => ({
  ...io,
  gh: {
    ...io.gh,
    post(path, body) {
      const b = between
      between = null
      b?.()
      return io.gh.post(path, body)
    },
  },
})

test("in-memory GitHub: two runs started by hand for one label event: the later claim stands down with no outcome, the earlier one answers, and nothing is lost", async () => {
  const w = world()
  const n = w.as("carol").open("Can the agent change the workflows?", "Asking before we hand it work.")
  w.as(OWNER).label(n, "question")
  const event = w.events.get(n).findLast((e) => e.event === "labeled").id
  // run B reads, claims and reads back between run A's read and run A's claim
  let b = null
  const a = await ask({ issue: n, event }, racing(w.io({ GITHUB_RUN_ID: "401" }), () => (b = prepare({ issue: n, event }, w.io({ GITHUB_RUN_ID: "402" })))))
  assert.deepEqual([a.outcome, a.reason], ["skipped", "another run took this question first"])
  assert.equal(b.go, true)
  const order = JSON.parse(JSON.stringify(b.order))
  const res = publish(order, JSON.stringify(await askAgent(order, w.io())), w.io({ GITHUB_RUN_ID: "402" }))
  assert.equal(res.outcome, "answered", JSON.stringify(res))
  const [claim, released] = w.mine(n)
  assert.equal(order.claim, claim.id)
  assert.deepEqual(parseMark("ask", claim.body), { repo: REPO, issue: n, event, run: "402", outcome: "answered" })
  assert.deepEqual(parseMark("ask", released.body), { repo: REPO, issue: n, event, run: "401", released: true })
  assert.equal(w.calls.length, 1)
  // later rounds: nothing dispatched again, nothing said to be lost
  w.advance(6 * 60 * MINUTE)
  await w.round()
  assert.deepEqual(w.runs, [])
  assert.doesNotMatch(w.notes().join("\n"), /did not come back/)
})

test("in-memory GitHub: the tick's reservation lands between a hand run's read and its claim: it is nobody's claim, the hand run answers, the run the tick dispatched stops", async () => {
  const w = world()
  const n = w.as("carol").open("Can the agent change the workflows?", "Asking before we hand it work.")
  w.as(OWNER).label(n, "question")
  const event = w.events.get(n).findLast((e) => e.event === "labeled").id
  // the tick's claim and dispatch land between the hand run's read and its claim
  const tickClaims = () => {
    w.gh.post(`issues/${n}/comments`, { body: claimBody(askKey(REPO, n, event), OWNER) })
    w.gh.dispatch(ASK_WORKFLOW, w.cfg.base, { issue: String(n), event: String(event) })
  }
  const hand = await ask({ issue: n, event }, racing(w.io({ GITHUB_RUN_ID: "401" }), tickClaims))
  assert.equal(hand.outcome, "answered", JSON.stringify(hand))
  await w.round()
  assert.deepEqual(w.roleRuns.map((r) => [r.outcome, r.reason]), [["skipped", "this question was answered already"]])
  assert.equal(w.calls.length, 1)
  assert.deepEqual(w.mine(n).map((c) => parseMark("ask", c.body)), [
    { repo: REPO, issue: n, event },
    { repo: REPO, issue: n, event, run: "401", outcome: "answered" },
  ])
})
