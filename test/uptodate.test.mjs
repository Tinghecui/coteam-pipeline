import assert from "node:assert/strict"
import { test } from "node:test"
import { COMPARE_FILES_MAX, carryOver } from "../cli/core/uptodate.mjs"

const f = (filename, sha = `b-${filename}`, o = {}) => ({ filename, status: "modified", sha, ...o })
const base = { reviewed: "r", head: "h", parents: ["r", "x"], onBase: true, before: [f("a.js"), f("b.js")], after: [f("a.js"), f("b.js")], incoming: [f("c.js")] }

test("carryOver: only a merge of the base into the reviewed commit, touching none of the PR's files, keeps the review", () => {
  assert.deepEqual(carryOver(base), { ok: true })
  assert.deepEqual(carryOver({ ...base, parents: ["r"] }), { ok: false, why: "not-update" })
  assert.deepEqual(carryOver({ ...base, parents: ["x", "r"] }), { ok: false, why: "not-update" })
  assert.deepEqual(carryOver({ ...base, head: "r" }), { ok: false, why: "not-update" })
  // a branch other than the base merged in: new code, whatever the files say
  assert.deepEqual(carryOver({ ...base, onBase: false }), { ok: false, why: "not-update" })
  assert.deepEqual(carryOver({ ...base, incoming: [f("b.js"), f("a.js")] }), { ok: false, why: "overlap", files: ["a.js", "b.js"] })
  // a rename counts under both names
  assert.deepEqual(carryOver({ ...base, incoming: [f("new.js", "s", { status: "renamed", previous_filename: "a.js" })] }), { ok: false, why: "overlap", files: ["a.js"] })
  assert.deepEqual(carryOver({ ...base, after: [f("a.js"), f("b.js", "other")] }), { ok: false, why: "changed" })
  assert.deepEqual(carryOver({ ...base, after: [f("a.js")] }), { ok: false, why: "changed" })
  assert.deepEqual(carryOver({ ...base, incoming: Array.from({ length: COMPARE_FILES_MAX }, (_, i) => f(`z${i}`)) }), { ok: false, why: "too-many" })
  assert.deepEqual(carryOver({ ...base, before: undefined }), { ok: false, why: "too-many" })
})
