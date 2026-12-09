import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { loadConfig } from "../cli/core/config.mjs"
import { applyReviewExtra, HOOK_KIND, hookAnswer, hookResult, parseRound, roundData, roundOutput, roundSummary } from "../cli/core/hooks.mjs"
import { after, before } from "../cli/roles/round.mjs"
import { commandOf } from "../cli/io/command.mjs"
import { run } from "../cli/io/proc.mjs"

const good = (o = {}) => ({ verdict: "approve", level: 0, problems: [], followups: [], summary: "fine", ...o })

test("hooks: the config takes a command line for a hook the engine knows, and nothing else", () => {
  assert.equal(loadConfig("version: 1\n").hooks.review_extra, "")
  assert.equal(loadConfig("version: 1\nhooks:\n  review_extra: .coteam/hooks/extra --strict\n").hooks.review_extra, ".coteam/hooks/extra --strict")
  assert.throws(() => loadConfig("version: 1\nhooks:\n  review_extra: [a]\n"), /hooks\.review_extra: must be a command line/)
  assert.throws(() => loadConfig("version: 1\nhooks:\n  after_lunch: x\n"), /hooks\.after_lunch/)
})

test("hooks: the answer is the last JSON object the hook printed; a failed run is an error with its reason", () => {
  assert.deepEqual(hookAnswer('note\n{"a":1}\n{"level":2}\n'), { level: 2 })
  assert.deepEqual(hookAnswer('{\n  "level": 1\n}'), { level: 1 })
  assert.equal(hookAnswer("nothing here\n[1]"), null)
  assert.deepEqual(hookResult("review_extra", { rc: 0, stdout: "{}", stderr: "" }), { answer: {} })
  assert.match(hookResult("review_extra", { rc: 3, stdout: '{"level":0}', stderr: "a\nno rules file\n" }).error, /^the review_extra hook failed \(exit 3\): no rules file$/)
  assert.match(hookResult("review_extra", { rc: 124, stdout: "", stderr: "" }).error, /did not finish in 5 minutes/)
  assert.match(hookResult("review_extra", { rc: 0, stdout: "ok", stderr: "" }).error, /printed no JSON answer/)
})

test("review_extra: it can raise the level and add problems, and nothing it says makes the review looser", () => {
  // a higher level is taken, with the reason next to it
  const up = applyReviewExtra(good({ level: 1 }), { level: 2, why: "touches the price list" })
  assert.deepEqual([up.out.verdict, up.out.level, up.out.followups], ["approve", 2, [{ kind: "other", what: "review_extra: level raised from 1 to 2: touches the price list" }]])
  // a lower one, or one that is no level, is not
  for (const level of [0, -1, 4, "3", 2.5, null]) assert.equal(applyReviewExtra(good({ level: 1 }), { level }).out.level, 1)
  // problems turn an approval into a rejection, under a kind of their own
  const no = applyReviewExtra(good({ level: 2, ask: "Sure?", options: [{ what: "a" }, { what: "b" }], recommend: 1 }), { problems: [{ where: "e2e/", what: "a P0 fix\nwithout a regression case" }, { what: "" }, "x"] })
  assert.deepEqual([no.out.verdict, no.out.problems, no.out.ask, no.out.options, no.out.recommend], ["reject", [{ kind: HOOK_KIND, where: "e2e/", what: "a P0 fix without a regression case" }], undefined, undefined, undefined])
  assert.deepEqual(no.notes, ["1 problem(s)"])
  // the reviewer's own problems stay, the hook's are added
  const both = applyReviewExtra(good({ verdict: "reject", problems: [{ kind: "logic", where: "a.js:1", what: "wrong" }] }), { problems: [{ what: "more" }] })
  assert.deepEqual(both.out.problems.map((p) => p.kind), ["logic", HOOK_KIND])
  // a person is asked already: the question stands, what the hook found goes next to it
  const human = applyReviewExtra(good({ verdict: "needs_human", ask: "Look at this?" }), { problems: [{ where: "x", what: "y" }] })
  assert.deepEqual([human.out.verdict, human.out.ask, human.out.problems, human.out.followups], ["needs_human", "Look at this?", [], [{ kind: "other", what: "review_extra: x: y" }]])
  // a verdict, a summary, an approval: not the hook's to give
  const loose = applyReviewExtra(good({ verdict: "reject", level: 3, problems: [{ kind: "logic", where: "", what: "w" }] }), { verdict: "approve", level: 0, problems: [], summary: "all good" })
  assert.deepEqual([loose.out.verdict, loose.out.level, loose.out.problems.length, loose.out.summary, loose.notes], ["reject", 3, 1, "fine", []])
  // at most ten problems
  assert.equal(applyReviewExtra(good(), { problems: Array.from({ length: 30 }, (_, k) => ({ what: `p${k}` })) }).out.problems.length, 10)
})

test("hooks: a hook is a file of the base checkout, fed JSON on stdin; one outside the repository is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-hook-test-"))
  try {
    writeFileSync(join(dir, "extra.sh"), '#!/bin/sh\nin=$(cat)\ncase "$in" in *\'"pr":7\'*) echo \'{"level":2,"why":"seen"}\';; *) exit 9;; esac\n')
    chmodSync(join(dir, "extra.sh"), 0o755)
    const c = commandOf("extra.sh", dir, "the review_extra hook")
    assert.deepEqual(hookResult("review_extra", run(c.bin, c.args, { cwd: dir, input: JSON.stringify({ pr: 7 }), env: { PATH: process.env.PATH } })), { answer: { level: 2, why: "seen" } })
    assert.match(hookResult("review_extra", run(c.bin, c.args, { cwd: dir, input: "{}", env: { PATH: process.env.PATH } })).error, /exit 9/)
    assert.throws(() => commandOf("../extra.sh", dir, "the review_extra hook"), /the review_extra hook "\.\.\/extra\.sh" is outside the repository/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- the hooks of a round ----------

test("round_before: what the hook says is reduced to what the dispatcher understands, entry by entry", () => {
  const sha = "a".repeat(40)
  const d = roundData({
    hold: [{ pr: 7, why: "deploy  freeze\nuntil Monday" }, { pr: "7", why: "a string is not a number" }, { pr: 8 }, "x"],
    fail: [{ pr: 9, sha, name: "canary", why: "error rate up" }, { pr: 9, sha: "not a sha", name: "canary", why: "x" }, { pr: 9, sha, name: "pipeline/review", why: "a slash is no name" }, { pr: 9, sha, name: "canary" }],
    answers: [{ item: 30, key: "b", by: "@ann", at: "2026-12-09T10:00:00+01:00", text: "keep  it" }, { item: 30, key: "BB", by: "ann", at: "2026-12-09T10:00:00Z" }, { item: 30, key: "A", by: "ann" }, { item: 30, key: "A", by: "not a login!", at: "2026-12-09T10:00:00Z" }],
    merge: [{ pr: 1 }],
  })
  assert.deepEqual(d, {
    hold: [{ pr: 7, why: "deploy freeze until Monday" }],
    fail: [{ pr: 9, sha, name: "canary", why: "error rate up" }],
    answers: [{ item: 30, key: "B", by: "ann", at: "2026-12-09T09:00:00.000Z", text: "keep it" }],
  })
  assert.deepEqual(roundData(null), { hold: [], fail: [], answers: [] })
  assert.deepEqual(roundData({ hold: "all" }), { hold: [], fail: [], answers: [] })
})

test("round_before: one line crosses to the dispatcher, and a hook that failed crosses as an error", () => {
  assert.equal(roundOutput(null), '{"ok":true}')
  assert.deepEqual(parseRound(roundOutput(null)), { hold: [], fail: [], answers: [] })
  const line = roundOutput({ answer: { hold: [{ pr: 7, why: "freeze" }] } })
  assert.ok(!line.includes("\n"))
  assert.deepEqual(parseRound(line).hold, [{ pr: 7, why: "freeze" }])
  assert.deepEqual(parseRound(roundOutput({ error: "the round_before hook failed (exit 2): no board" })), { error: "the round_before hook failed (exit 2): no board" })
  assert.match(parseRound(roundOutput({ answer: { hold: Array.from({ length: 100 }, (_, k) => ({ pr: k + 1, why: "x".repeat(200) })), answers: Array.from({ length: 30 }, (_, k) => ({ item: k + 1, key: "A", by: "ann", at: "2026-12-09T10:00:00Z", text: "y".repeat(600) })) } })).hold.length.toString(), /^100$/)
  // no hooks in use: nothing; hooks in use and nothing arrived: an error, never "no hook"
  assert.equal(parseRound(""), null)
  assert.match(parseRound("", { expected: true }).error, /handed nothing over/)
  // what arrives is data and is read as data
  assert.match(parseRound("not json", { expected: true }).error, /is not JSON/)
  assert.match(parseRound('{"hold":[{"pr":1,"why":"x"}]}').error, /is not its answer/)
  assert.match(parseRound("[1]").error, /is not JSON/)
})

test("round_before and round_after: the role runs the configured command and survives one that breaks", () => {
  const out = []
  const logs = []
  const calls = []
  const deps = (hooks, hook) => ({ config: { hooks }, repo: "o/r", hook: (...a) => (calls.push(a), hook(...a)), write: (t) => out.push(t), log: (l) => logs.push(l) })
  before(deps({ round_before: "" }, () => assert.fail("no hook is configured")))
  assert.deepEqual(out, ['{"ok":true}'])
  before(deps({ round_before: "bin/before --x" }, () => ({ answer: { hold: [{ pr: 3, why: "freeze" }] } })))
  assert.deepEqual([calls[0].slice(0, 3), JSON.parse(out[1])], [["round_before", "bin/before --x", { hook: "round_before", repo: "o/r" }], { ok: true, hold: [{ pr: 3, why: "freeze" }], fail: [], answers: [] }])
  before(deps({ round_before: "../outside" }, () => { throw new Error('the round_before hook "../outside" is outside the repository') }))
  assert.match(JSON.parse(out[2]).error, /outside the repository/)
  // after: told the summary; without a hook or a summary nothing runs; a failure is a warning
  calls.length = 0
  assert.deepEqual(after(deps({ round_after: "" }, () => assert.fail("no hook")), '{"mode":"on"}'), { ok: true })
  assert.deepEqual(after(deps({ round_after: "bin/after" }, () => assert.fail("nothing to tell")), ""), { ok: true })
  assert.deepEqual(after(deps({ round_after: "bin/after" }, () => ({ answer: {} })), '{"mode":"on","done":["merge PR #4"]}'), { ok: true })
  assert.deepEqual(calls[0].slice(0, 3), ["round_after", "bin/after", { hook: "round_after", repo: "o/r", round: { mode: "on", done: ["merge PR #4"] } }])
  assert.deepEqual(after(deps({ round_after: "bin/after" }, () => ({ error: "the round_after hook failed (exit 1)" })), '{"mode":"on"}'), { ok: true, warning: "the round_after hook failed (exit 1)" })
})

test("round_after: the summary says what the round set out to do and what came of it, in one line", () => {
  const plan = {
    merge: [{ pr: 4, sha: "h", method: "squash", issue: 2, row: 0, by: "review", actions: [{ do: "merge" }] }],
    applyAnswers: [{ item: 30, key: "B", text: "keep it", by: "ann", how: "answer", effect: "rework", pr: 5, actions: [] }],
    applyDefaults: [{ item: 31, key: "A", text: "", by: "", how: "default", effect: "merge", pr: 6, kept: true, actions: [] }],
    openItems: [{ kind: "pr-ask", cause: "level2", pr: 7, title: "[decide] ...", actions: [] }],
    waiting: [{ item: 32, kind: "pr-release", pr: 8, due: null }],
    dispatchFix: [{ issue: 9, row: 1, actions: [] }],
  }
  const text = roundSummary(plan, { mode: "on", done: ["merge PR #4"], failures: [{ what: "close item #3", error: "502" }] })
  assert.ok(!text.includes("\n"))
  assert.deepEqual(JSON.parse(text), {
    mode: "on",
    done: ["merge PR #4"],
    failed: ["close item #3: 502"],
    planned: {
      merge: [{ pr: 4, issue: 2, row: 0, by: "review" }],
      answers: [{ item: 30, key: "B", by: "ann", how: "answer", effect: "rework", pr: 5, text: "keep it" }, { item: 31, key: "A", how: "default", effect: "merge", pr: 6, kept: true }],
      items_opened: [{ kind: "pr-ask", cause: "level2", pr: 7, title: "[decide] ..." }],
      items_closed: [],
      waiting: [{ item: 32, kind: "pr-release", pr: 8 }],
      fix: [{ issue: 9, row: 1 }],
      rework: [],
      review: [],
    },
  })
})
