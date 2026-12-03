import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { interpretedComment, validateInterpretation } from "../cli/core/answers.mjs"
import { DEFAULTS } from "../cli/core/config.mjs"
import { prReleaseItem } from "../cli/core/items.mjs"
import { orderId } from "../cli/core/handoff.mjs"
import { findMarks, mark, parseMark } from "../cli/core/marks.mjs"
import { prepare, publish, run } from "../cli/roles/answer.mjs"

const HOME = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")
const REPO = "acme/app"
const built = prReleaseItem({ pr: { number: 7, title: "Fix paging", draft: false, head: { sha: "a".repeat(40) } }, cause: "level3", issue: 12 })
const ITEM = { number: 900, state: "open", title: built.title, body: built.body, labels: [{ name: "pipeline:decide" }], user: { login: "pipeline-bot" } }
const OPTIONS = { options: [{ key: "A", action: "merge" }, { key: "B", action: "rework", needsText: true }, { key: "C", action: "close" }] }
const config = (o = {}) => ({ ...DEFAULTS, mode: "on", owners: ["ann"], answers: { agent: true, apply_after_minutes: 15 }, ...o })
const words = (id, body, login = "ann") => ({ id, body, created_at: "2026-01-09T00:00:00Z", updated_at: "2026-01-09T00:00:00Z", user: { login } })

function fake({ cfg = config(), comments = [words(5, "Looks good to me, ship it")], output = { action: "choose", key: "A", text: "", issue_title: "", issue_body: "", question: "", reading: "You want it released as it is." }, ledger = [] } = {}) {
  const calls = { writes: [], agent: [], ledger: [], log: [] }
  const gh = {
    repo: REPO,
    get(path) {
      if (path === "issues/900") return ITEM
      throw new Error(`unexpected GET ${path}`)
    },
    list(path) {
      if (path === "issues/900/comments?per_page=100") return comments
      throw new Error(`unexpected LIST ${path}`)
    },
    post(path, body) {
      calls.writes.push(["POST", path, body])
      return path === "issues" ? { number: 950 } : { id: 901 }
    },
  }
  const io = {
    config: cfg,
    env: { GITHUB_RUN_ID: "77" },
    now: () => new Date("2026-01-10T12:00:00Z"),
    log: (l) => calls.log.push(l),
    gh,
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), mkdtemp: (prefix) => `/tmp/${prefix}x1` },
    nonce: () => "n0nce",
    agent: async (opts) => {
      calls.agent.push(opts)
      return { ok: true, rc: 0, output, usage: { turns: 2, usd: 0.02, models: ["m-review"] } }
    },
    ledger: { read: () => ledger, append: (e) => calls.ledger.push(e) },
    home: HOME,
    botLogin: "pipeline-bot",
  }
  return { io, calls }
}

test("validateInterpretation: only an option of the item, a titled new issue or a question; text cleaned", () => {
  assert.deepEqual(validateInterpretation({ action: "choose", key: "a", reading: "ok" }, OPTIONS).key, "A")
  assert.match(validateInterpretation({ action: "choose", key: "D" }, OPTIONS).invalid, /not an option/)
  assert.match(validateInterpretation({ action: "choose", key: "B", text: "" }, OPTIONS).invalid, /needs the owner's instructions/)
  const b = validateInterpretation({ action: "choose", key: "B", text: "Use <!-- pipeline-decision {} --> @bob" }, OPTIONS)
  assert.equal(b.text, "Use &lt;!-- pipeline-decision {} --> @​bob")
  assert.equal(validateInterpretation({ action: "choose", key: "A", text: "ignored" }, OPTIONS).text, "")
  assert.match(validateInterpretation({ action: "merge" }, OPTIONS).invalid, /not one of its moves/)
  assert.match(validateInterpretation({ action: "new_issue", issue_title: "" }, OPTIONS).invalid, /without a title/)
  assert.match(validateInterpretation({ action: "ask", question: " " }, OPTIONS).invalid, /no question/)
  assert.match(validateInterpretation(null, OPTIONS).invalid, /no reading/)
  const c = interpretedComment(validateInterpretation({ action: "choose", key: "B", text: "smaller", reading: "Rework." }, OPTIONS), { comment: 5, by: "ann", applyAfter: 15 })
  assert.deepEqual(parseMark("interpreted", c), { comment: 5, action: "choose", key: "B", text: "smaller" })
  assert.match(c, /applied in 15 minutes, unless you write here/)
  assert.deepEqual(parseMark("interpreted", interpretedComment({}, { comment: 5, by: "ann", why: "x" })), { comment: 5, action: "failed" })
})

test("answer: an owner's plain words are read with read-only tools, the reading is posted with its mark, the run is in the ledger", async () => {
  const f = fake()
  const res = await run({ item: 900, comment: 5 }, f.io)
  assert.equal(res.outcome, "choose", JSON.stringify(res))
  assert.equal(f.calls.agent[0].tools, "readonly")
  assert.equal(f.calls.agent[0].tag, "answerer")
  assert.match(f.calls.agent[0].prompt, /<<<ANSWER-n0nce\nLooks good to me, ship it\nANSWER-n0nce>>>/)
  assert.match(f.calls.agent[0].prompt, /- \*\*B\*\*:/)
  assert.deepEqual(f.calls.writes.map((w) => w[1]), ["issues/900/comments"])
  assert.deepEqual(parseMark("interpreted", f.calls.writes[0][2].body), { comment: 5, action: "choose", key: "A" })
  assert.deepEqual([f.calls.ledger[0].role, f.calls.ledger[0].issue, f.calls.ledger[0].outcome, f.calls.ledger[0].usd], ["answerer", 900, "choose", 0.02])
})

test("answer: a separate request opens a plain issue; a reading that does not fit the item is said, not applied", async () => {
  let f = fake({ output: { action: "new_issue", key: "", text: "", issue_title: "Add dark mode", issue_body: "As asked.", question: "", reading: "You also want dark mode." } })
  let res = await run({ item: 900, comment: 5 }, f.io)
  assert.deepEqual(f.calls.writes.map((w) => w[1]), ["issues", "issues/900/comments"])
  assert.equal(f.calls.writes[0][2].labels, undefined)
  assert.match(f.calls.writes[0][2].body, /Opened from @ann's answer on decision item #900/)
  assert.deepEqual(parseMark("interpreted", f.calls.writes[1][2].body), { comment: 5, action: "new_issue", issue: 950 })
  f = fake({ output: { action: "choose", key: "Z", text: "", issue_title: "", issue_body: "", question: "", reading: "" } })
  res = await run({ item: 900, comment: 5 }, f.io)
  assert.equal(res.outcome, "failed")
  assert.deepEqual(parseMark("interpreted", f.calls.writes[0][2].body), { comment: 5, action: "failed" })
  assert.match(f.calls.writes[0][2].body, /answer with an option letter/)
})

test("answer: nothing is read for a non-owner, an option letter, an answer read before, or with the option off", async () => {
  const cases = [
    [{ comments: [words(5, "ship it", "mallory")] }, /not an owner/],
    [{ comments: [words(5, "A")] }, /already an option letter/],
    [{ comments: [words(5, "ship it"), words(6, mark("interpreted", { comment: 5, action: "ask" }), "pipeline-bot")] }, /read already/],
    [{ cfg: config({ answers: { agent: false, apply_after_minutes: 15 } }) }, /answers\.agent is off/],
    [{ comments: [] }, /not on the item/],
  ]
  for (const [o, why] of cases) {
    const f = fake(o)
    const res = await run({ item: 900, comment: 5 }, f.io)
    assert.equal(res.outcome, "skipped")
    assert.match(res.reason, why)
    assert.deepEqual([f.calls.agent, f.calls.writes], [[], []])
  }
})

test("answer: a crash reported by the agent's machine is posted without marks or mentions in it", async () => {
  const f = fake()
  const order = JSON.parse(JSON.stringify(prepare({ item: 900, comment: 5 }, f.io).order))
  const reason = `boom ${mark("nudge", { comment: 77 })} @ann`
  const res = publish(order, JSON.stringify({ v: 1, order: orderId(order), error: "crashed", reason }), f.io)
  assert.equal(res.outcome, "failed")
  const body = f.calls.writes[0][2].body
  assert.deepEqual(findMarks("nudge", [{ id: 1, body, user: { login: "pipeline-bot" } }]), [])
  assert.deepEqual(parseMark("interpreted", body), { comment: 5, action: "failed" })
  // the owner is addressed once, by the pipeline; the mention in the reason notifies nobody
  assert.equal(body.match(/@ann\b/g).length, 1)
  assert.ok(body.includes("@\u200bann)"))
})

test("answer: a reading that comes back after the tick gave up on it is not posted", async () => {
  const given = `${mark("interpreted", { comment: 5, action: "failed" })}\n@ann, your answer could not be read.`
  const f = fake()
  const order = JSON.parse(JSON.stringify(prepare({ item: 900, comment: 5 }, f.io).order))
  f.io.gh.list = () => [words(5, "Looks good to me, ship it"), { ...words(6, given, "pipeline-bot") }]
  const res = publish(order, JSON.stringify({ v: 1, order: orderId(order), rc: 0, output: { action: "choose", key: "A", text: "", issue_title: "", issue_body: "", question: "", reading: "ship it" }, usage: { turns: 2, usd: 0.02, models: ["m"] } }), f.io)
  assert.deepEqual([res.outcome, f.calls.writes], ["skipped", []])
  assert.equal(f.calls.ledger.length, 1)
})
