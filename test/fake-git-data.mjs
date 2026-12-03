// GitHub's Git Data API (blobs, trees, commits, refs) in memory, for the tests of the
// screenshots branch (cli/roles/preview-store.mjs). Each method answers the paths it knows and
// returns undefined for the rest, so a test's own fake can fall through to it.
let next = 1
const id = () => (next++).toString(16).padStart(40, "0")

export function gitData() {
  const s = { blobs: {}, trees: {}, commits: {}, refs: {}, calls: [] }
  // a tree's entries with the paths of its subfolders expanded: { "pr-5/abc/1-a.png": sha }
  const flat = (treeSha, at = "") =>
    Object.assign({}, ...(s.trees[treeSha] || []).map((e) => (e.type === "tree" ? flat(e.sha, `${at}${e.path}/`) : { [`${at}${e.path}`]: e.sha })))
  // make the nested trees for { path: blobSha }
  const build = (files) => {
    const top = new Map()
    for (const [path, sha] of Object.entries(files)) {
      const [head, ...rest] = path.split("/")
      if (!rest.length) top.set(head, { path: head, mode: "100644", type: "blob", sha })
      else {
        const sub = top.get(head)?.files || {}
        sub[rest.join("/")] = sha
        top.set(head, { path: head, files: sub })
      }
    }
    const entries = [...top.values()].map((e) => (e.files ? { path: e.path, mode: "040000", type: "tree", sha: build(e.files) } : e))
    const sha = id()
    s.trees[sha] = entries.sort((a, b) => (a.path < b.path ? -1 : 1))
    return sha
  }
  const refOf = (path) => path.replace(/^git\/refs\/heads\//, "").split("/").map(decodeURIComponent).join("/")
  return {
    s,
    // the files on a branch: { path: base64 }
    files(branch) {
      const c = s.refs[`refs/heads/${branch}`]
      if (!c) return null
      return Object.fromEntries(Object.entries(flat(s.commits[c].tree)).map(([p, b]) => [p, s.blobs[b]]))
    },
    get(path) {
      let m
      if ((m = /^git\/commits\/(\w+)$/.exec(path))) return s.commits[m[1]] && { sha: m[1], tree: { sha: s.commits[m[1]].tree }, parents: s.commits[m[1]].parents.map((p) => ({ sha: p })) }
      if ((m = /^git\/trees\/(\w+)(\?recursive=1)?$/.exec(path))) {
        if (!s.trees[m[1]]) return undefined
        if (!m[2]) return { sha: m[1], tree: s.trees[m[1]] }
        const all = []
        const walk = (t, at) => {
          for (const e of s.trees[t]) {
            all.push({ ...e, path: `${at}${e.path}` })
            if (e.type === "tree") walk(e.sha, `${at}${e.path}/`)
          }
        }
        walk(m[1], "")
        return { sha: m[1], tree: all }
      }
      if ((m = /^git\/blobs\/(\w+)$/.exec(path))) return s.blobs[m[1]] !== undefined ? { sha: m[1], encoding: "base64", content: s.blobs[m[1]].replace(/(.{60})/g, "$1\n") } : undefined
      return undefined
    },
    list(path) {
      const m = /^git\/matching-refs\/heads\/(.+)$/.exec(path)
      if (!m) return undefined
      const want = `refs/heads/${m[1].split("/").map(decodeURIComponent).join("/")}`
      return Object.entries(s.refs)
        .filter(([r]) => r.startsWith(want))
        .map(([ref, sha]) => ({ ref, object: { sha, type: "commit" } }))
    },
    post(path, data) {
      s.calls.push({ do: "POST", path, data })
      if (path === "git/blobs") {
        const sha = id()
        s.blobs[sha] = data.content
        return { sha }
      }
      if (path === "git/trees") {
        const files = data.base_tree ? flat(data.base_tree) : {}
        for (const e of data.tree) {
          if (e.type === "blob") files[e.path] = e.sha
          else for (const [p, b] of Object.entries(flat(e.sha))) files[`${e.path}/${p}`] = b
        }
        return { sha: build(files) }
      }
      if (path === "git/commits") {
        const sha = id()
        s.commits[sha] = { tree: data.tree, parents: data.parents, message: data.message }
        return { sha }
      }
      if (path === "git/refs") {
        if (s.refs[data.ref]) throw new Error("HTTP 422: Reference already exists")
        s.refs[data.ref] = data.sha
        return { ref: data.ref }
      }
      return undefined
    },
    patch(path, data) {
      if (!path.startsWith("git/refs/heads/")) return undefined
      s.calls.push({ do: "PATCH", path, data })
      const ref = `refs/heads/${refOf(path)}`
      if (!s.refs[ref]) throw new Error("HTTP 422: Reference does not exist")
      if (!data.force && !s.commits[data.sha].parents.includes(s.refs[ref])) throw new Error("HTTP 422: Update is not a fast forward")
      s.refs[ref] = data.sha
      return { ref }
    },
    del(path) {
      if (!path.startsWith("git/refs/heads/")) return undefined
      s.calls.push({ do: "DELETE", path })
      delete s.refs[`refs/heads/${refOf(path)}`]
      return true
    },
  }
}

// The first bytes of an image of each kind, and a few more.
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3])
export const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2])
export const GIF = Buffer.from("GIF89a....")
export const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WEBPVP8 ")])
