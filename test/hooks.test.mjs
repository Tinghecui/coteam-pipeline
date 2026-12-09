import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { loadConfig } from "../cli/core/config.mjs"
import { applyReviewExtra, HOOK_KIND, hookAnswer, hookResult } from "../cli/core/hooks.mjs"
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
