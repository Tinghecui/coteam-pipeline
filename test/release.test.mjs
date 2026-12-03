import assert from "node:assert/strict"
import { test } from "node:test"
import { bumpOf, compareVersions, globMatch, newestTag, nextTag, trackOf, versionOf } from "../cli/core/release.mjs"

test("trackOf: the pattern in force; off unless tracked or tagged", () => {
  assert.equal(trackOf({}), "")
  assert.equal(trackOf({ release: { tag: false, prefix: "v", track: "" } }), "")
  assert.equal(trackOf({ release: { tag: true, prefix: "v", track: "" } }), "v*")
  assert.equal(trackOf({ release: { tag: false, prefix: "v", track: "release-*" } }), "release-*")
})

test("tags: a pattern with *, the highest version wins, a pre-release comes before its release", () => {
  assert.ok(globMatch("v*", "v1.2.3"))
  assert.ok(!globMatch("v*", "x1.2.3"))
  assert.ok(globMatch("app/v*", "app/v1.0.0"))
  assert.ok(!globMatch("v1.*", "v1x2"))
  assert.deepEqual(versionOf("v1.2.3-rc.1"), { major: 1, minor: 2, patch: 3, pre: "rc.1" })
  assert.equal(versionOf("latest"), null)
  assert.ok(compareVersions(versionOf("1.2.3-rc1"), versionOf("1.2.3")) < 0)
  assert.equal(newestTag(["v0.9.0", "v0.10.0", "v0.10.0-rc1", "latest", "x9.9.9"], "v*"), "v0.10.0")
  assert.equal(newestTag(["latest"], "*"), null)
  assert.equal(newestTag([], "v*"), null)
})

test("nextTag and bumpOf: patch by default, labels for more, a first release at 0.1.0", () => {
  assert.equal(nextTag("v1.2.3", "patch", "v"), "v1.2.4")
  assert.equal(nextTag("v1.2.3", "minor", "v"), "v1.3.0")
  assert.equal(nextTag("v1.2.3", "major", "v"), "v2.0.0")
  assert.equal(nextTag("v1.3.0-rc.1", "patch", "v"), "v1.3.0")
  assert.equal(nextTag(null, "patch", "v"), "v0.1.0")
  assert.equal(nextTag(null, "major", ""), "1.0.0")
  const L = { release_minor: "release:minor", release_major: "release:major" }
  assert.equal(bumpOf([{ labels: [] }], L), "patch")
  assert.equal(bumpOf([{ labels: ["release:minor"] }, { labels: [] }], L), "minor")
  assert.equal(bumpOf([{ labels: ["release:minor"] }, { labels: ["release:major"] }], L), "major")
})
