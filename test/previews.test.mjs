// Screenshots of a change (stack.preview): what counts as an image, the limits, the part of
// the description, which folders are pruned (core/previews.mjs), and the branch they are kept
// on (cli/roles/preview-store.mjs).
import assert from "node:assert/strict"
import test from "node:test"
import { cleanPreviews, imageKind, MAX_IMAGE_BYTES, MAX_IMAGES, previewFolder, previewSection, staleFolders } from "../cli/core/previews.mjs"
import { folders, headOf, load, prune, save } from "../cli/roles/preview-store.mjs"
import { GIF, gitData, JPG, PNG, WEBP } from "./fake-git-data.mjs"

const b64 = (buf) => Buffer.from(buf).toString("base64")
const big = (n) => Buffer.concat([PNG, Buffer.alloc(n - PNG.length)])

test("imageKind: by the first bytes, whatever the name says", () => {
  assert.deepEqual([PNG, JPG, GIF, WEBP].map((b) => imageKind(new Uint8Array(b))), ["png", "jpg", "gif", "webp"])
  for (const bad of [Buffer.from("<svg onload=x>"), Buffer.from("RIFF0000WAVE"), Buffer.alloc(0), PNG.subarray(0, 4)]) assert.equal(imageKind(new Uint8Array(bad)), "")
  assert.equal(imageKind("not bytes"), "")
})

test("cleanPreviews: images only, plain names with the right extension, at most 6, 1 MB each and 2 MB together", () => {
  const out = cleanPreviews([
    { name: "../../etc/Home page.svg", b64: b64(PNG) },
    { name: "script.html", b64: b64("<html>") },
    { name: "x", b64: "not base64!" },
    { name: "photo.png", b64: b64(JPG) },
    null,
    "a string",
    { b64: b64(GIF) },
  ])
  assert.deepEqual(
    out.map((p) => p.name),
    ["1-etc-Home-page.png", "2-photo.jpg", "3-screen.gif"],
  )
  // the names it gives come back as they are
  assert.deepEqual(cleanPreviews(out).map((p) => p.name), out.map((p) => p.name))
  // too big alone; and together past the total
  assert.equal(cleanPreviews([{ name: "a", b64: b64(big(MAX_IMAGE_BYTES + 1)) }]).length, 0)
  assert.equal(cleanPreviews([0, 1, 2].map(() => ({ name: "a", b64: b64(big(900000)) }))).length, 2)
  assert.equal(cleanPreviews(Array.from({ length: 9 }, () => ({ name: "a", b64: b64(PNG) }))).length, MAX_IMAGES)
  assert.deepEqual(cleanPreviews("nothing"), [])
})

test("previewSection and the folders: one image per line, linked on the branch; old pull requests' folders are pruned", () => {
  assert.equal(previewFolder(12, "0123456789abcdef0123"), "pr-12/0123456789ab")
  const text = previewSection({ repo: "o/r", branch: "pipeline/previews", folder: "pr-12/0123456789ab", names: ["1-home.png"], title: "Screenshots" })
  assert.equal(text, "## Screenshots\n\n![1-home.png](https://github.com/o/r/blob/pipeline/previews/pr-12/0123456789ab/1-home.png?raw=true)\n")
  assert.equal(previewSection({ repo: "o/r", branch: "b", folder: "f", names: [], title: "S" }), "")
  assert.deepEqual(staleFolders(["pr-1", "pr-2", "pr-3", "notes", "pr-x"], [2], [3]), ["pr-1"])
})

test("the branch: saved on top of what is there, read back as images only, pruned to one commit without parents", () => {
  const g = gitData()
  const gh = { get: g.get, list: g.list, post: g.post, patch: g.patch, del: g.del }
  const branch = "pipeline/previews"
  assert.equal(headOf(gh, branch), null)
  assert.deepEqual(folders(gh, branch), [])
  assert.deepEqual(load(gh, branch, "pr-1/aaa"), [])

  save(gh, branch, "pr-1/aaa", cleanPreviews([{ name: "home", b64: b64(PNG) }]), "first")
  save(gh, branch, "pr-2/bbb", cleanPreviews([{ name: "list", b64: b64(JPG) }, { name: "menu", b64: b64(GIF) }]), "second")
  assert.deepEqual(Object.keys(g.files(branch)).sort(), ["pr-1/aaa/1-home.png", "pr-2/bbb/1-list.jpg", "pr-2/bbb/2-menu.gif"])
  assert.deepEqual(folders(gh, branch), ["pr-1", "pr-2"])
  // the second commit is on top of the first, and the update was not forced
  const head = headOf(gh, branch)
  assert.equal(g.s.commits[head.commit].parents.length, 1)
  assert.ok(g.s.calls.filter((c) => c.do === "PATCH").every((c) => c.data.force === false))
  // a branch with a prefix that only starts the same is not this one
  g.s.refs["refs/heads/pipeline/previews-old"] = head.commit

  // what is not an image on the branch is not handed on
  const shots = load(gh, branch, "pr-2/bbb")
  assert.deepEqual(shots.map((s) => [s.name, s.kind]), [["1-list.jpg", "jpg"], ["2-menu.gif", "gif"]])
  assert.equal(shots[0].b64, b64(JPG))

  prune(gh, branch, ["pr-1"])
  assert.deepEqual(Object.keys(g.files(branch)).sort(), ["pr-2/bbb/1-list.jpg", "pr-2/bbb/2-menu.gif"])
  assert.deepEqual(g.s.commits[headOf(gh, branch).commit].parents, [])
  prune(gh, branch, ["pr-2"])
  assert.equal(g.files(branch), null)
  assert.equal(prune(gh, branch, ["pr-2"]), null)
})

test("save: another job moved the branch in the meantime, the commit is made again on the new head", () => {
  const g = gitData()
  const branch = "pipeline/previews"
  let raced = false
  const gh = {
    get: g.get,
    list: g.list,
    post: g.post,
    del: g.del,
    patch: (path, data) => {
      if (!raced) {
        raced = true
        save({ ...gh, patch: g.patch }, branch, "pr-9/ccc", cleanPreviews([{ name: "other", b64: b64(PNG) }]), "the other job")
      }
      return g.patch(path, data)
    },
  }
  save({ ...gh, patch: g.patch }, branch, "pr-1/aaa", cleanPreviews([{ name: "home", b64: b64(PNG) }]), "first")
  save(gh, branch, "pr-2/bbb", cleanPreviews([{ name: "list", b64: b64(PNG) }]), "second")
  assert.deepEqual(Object.keys(g.files(branch)).sort(), ["pr-1/aaa/1-home.png", "pr-2/bbb/1-list.png", "pr-9/ccc/1-other.png"])
})
