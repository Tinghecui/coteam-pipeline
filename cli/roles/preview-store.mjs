// The branch the screenshots are kept on (stack.preview, core/previews.mjs), through the Git
// Data API with the bot's token: nothing is checked out. The executor's publishing job saves
// a pull request's images, the reviewer's first job loads them, the tick prunes the folders of
// pull requests closed a while ago.
import { cleanPreviews, imageKind } from "../core/previews.mjs"

const refPath = (name) => String(name).split("/").map(encodeURIComponent).join("/")

// The branch's newest commit and its tree: { commit, tree } | null when there is no branch.
export function headOf(gh, branch) {
  const ref = `refs/heads/${branch}`
  const hit = (gh.list(`git/matching-refs/heads/${refPath(branch)}`) || []).find((r) => r.ref === ref)
  if (!hit?.object?.sha) return null
  return { commit: hit.object.sha, tree: gh.get(`git/commits/${hit.object.sha}`)?.tree?.sha }
}

// The folders at the top of the branch (pr-<n>); [] when there is no branch.
export function folders(gh, branch) {
  const head = headOf(gh, branch)
  if (!head) return []
  return (gh.get(`git/trees/${head.tree}`)?.tree || []).filter((e) => e.type === "tree").map((e) => e.path)
}

// Add the images under `folder`, on top of what is there. Another job may move the branch in
// the meantime: the update is not forced, and is tried once more on the new head.
// shots: [{ name, b64 }] (cleanPreviews) -> the new commit
export function save(gh, branch, folder, shots, message) {
  const entries = shots.map((s) => ({ path: `${folder}/${s.name}`, mode: "100644", type: "blob", sha: gh.post("git/blobs", { content: s.b64, encoding: "base64" }).sha }))
  for (let attempt = 0; ; attempt++) {
    const head = headOf(gh, branch)
    const tree = gh.post("git/trees", { ...(head ? { base_tree: head.tree } : {}), tree: entries }).sha
    const commit = gh.post("git/commits", { message, tree, parents: head ? [head.commit] : [] }).sha
    try {
      if (head) gh.patch(`git/refs/heads/${refPath(branch)}`, { sha: commit, force: false })
      else gh.post("git/refs", { ref: `refs/heads/${branch}`, sha: commit })
      return commit
    } catch (e) {
      if (attempt >= 1) throw e
    }
  }
}

// The images under `folder`, believed no more than the agent's: [{ name, kind, b64 }].
export function load(gh, branch, folder) {
  const head = headOf(gh, branch)
  if (!head) return []
  const blobs = (gh.get(`git/trees/${head.tree}?recursive=1`)?.tree || []).filter((e) => e.type === "blob" && e.path.startsWith(`${folder}/`) && !e.path.slice(folder.length + 1).includes("/"))
  const shots = blobs.map((e) => ({ name: e.path.slice(folder.length + 1), b64: String(gh.get(`git/blobs/${e.sha}`)?.content || "").replace(/\s+/g, "") }))
  return cleanPreviews(shots.filter((s) => imageKind(new Uint8Array(Buffer.from(s.b64, "base64")))))
}

// Write the branch anew without the folders in `drop`: one commit without parents, so the old
// images are no longer reachable. Nothing left: the branch is deleted. An image saved in the
// moment between the read and the write here is lost with them; its pull request then shows a
// broken link, which the next rework mends.
export function prune(gh, branch, drop) {
  const head = headOf(gh, branch)
  if (!head) return null
  const gone = new Set(drop)
  const keep = (gh.get(`git/trees/${head.tree}`)?.tree || []).filter((e) => !gone.has(e.path))
  if (!keep.length) return gh.del(`git/refs/heads/${refPath(branch)}`)
  const tree = gh.post("git/trees", { tree: keep.map((e) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha })) }).sha
  const commit = gh.post("git/commits", { message: `Screenshots of ${keep.length} pull request(s)`, tree, parents: [] }).sha
  return gh.patch(`git/refs/heads/${refPath(branch)}`, { sha: commit, force: true })
}
