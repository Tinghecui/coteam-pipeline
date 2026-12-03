import assert from "node:assert/strict"
import { test } from "node:test"
import { actionsRef, logTail } from "../cli/core/ci-log.mjs"

test("actionsRef: a link to an Actions run or job, of any repository; anything else is null", () => {
  assert.deepEqual(actionsRef("https://github.com/o/r/actions/runs/7"), { repo: "o/r", run: 7, job: null })
  assert.deepEqual(actionsRef("https://github.com/o/r.js/actions/runs/7/job/9"), { repo: "o/r.js", run: 7, job: 9 })
  assert.deepEqual(actionsRef("https://github.com/o/r/actions/runs/7/attempts/2"), { repo: "o/r", run: 7, job: null })
  assert.deepEqual(actionsRef("https://github.com/o/r/actions/runs/7/job/9?pr=3#step:4:1"), { repo: "o/r", run: 7, job: 9 })
  for (const u of ["", null, "https://ci.example.invalid/o/r/actions/runs/7", "https://github.com/o/r/pull/3", "https://github.com/o/r/actions/runs/7x", "http://github.com/o/r/actions/runs/7", "https://github.com/../../actions/runs/7", "https://github.com/o/../actions/runs/7"]) assert.equal(actionsRef(u), null, String(u))
})

test("logTail: the lines up to the last error, without timestamps and colours, cut from the front", () => {
  const log = ["2026-11-15T10:00:00.1Z a", "2026-11-15T10:00:01Z \x1b[1mb\x1b[0m", "##[error]boom", "Post job cleanup.", "", ""].join("\r\n")
  assert.equal(logTail(log), "a\nb\n##[error]boom")
  assert.equal(logTail("x\ny\nz"), "x\ny\nz")
  assert.equal(logTail("1\n2\n3\n4", { lines: 2 }), "3\n4")
  assert.equal(logTail("abcdef", { chars: 3 }), "…def")
  assert.equal(logTail(""), "")
})
