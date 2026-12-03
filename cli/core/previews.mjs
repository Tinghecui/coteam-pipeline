// Screenshots of a change (stack.preview). Pure.
//
// When a change touches stack.ui_paths, the executor's agent job runs the team's
// stack.preview command after the checks, with PIPELINE_PREVIEW_DIR set to an empty
// directory; the images the command leaves there ride in the result. The publishing job
// believes none of it: it keeps only files that are images by their first bytes, within the
// limits below, and writes them under pr-<n>/<commit>/ on the branch <branch_prefix>previews,
// a branch with no history of its own (every commit there is the pipeline's). The pull
// request shows them, and the reviewer gets them with the code. The tick drops the folders
// of pull requests closed more than PRUNE_DAYS ago by writing the branch anew, without
// parents, so the old images can be collected.

export const MAX_IMAGES = 6
// The contents API hands out files up to 1 MB with their content; the reviewer's job reads them that way.
export const MAX_IMAGE_BYTES = 1000000
export const MAX_TOTAL_BYTES = 2000000
export const PRUNE_DAYS = 7
export const PREVIEW_DIR = ".pipeline-previews"

export const previewBranch = (config) => `${config.branch_prefix}previews`

// What an image is by its first bytes: "png" | "jpg" | "gif" | "webp" | "".
export function imageKind(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(0)
  const at = (i, ...v) => v.every((x, k) => b[i + k] === x)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png"
  if (at(0, 0xff, 0xd8, 0xff)) return "jpg"
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif"
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp"
  return ""
}

// The images of a result, as far as they can be believed: [{ name, kind, b64 }], in order.
// name: a plain file name, kept for the reader; the extension is the kind's own.
export function cleanPreviews(list) {
  const out = []
  let total = 0
  for (const p of Array.isArray(list) ? list : []) {
    if (out.length >= MAX_IMAGES) break
    if (!p || typeof p !== "object" || typeof p.b64 !== "string" || p.b64.length > (MAX_IMAGE_BYTES * 4) / 3 + 8) continue
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(p.b64)) continue
    const bytes = new Uint8Array(Buffer.from(p.b64, "base64"))
    const kind = imageKind(bytes)
    if (!kind || bytes.length > MAX_IMAGE_BYTES || total + bytes.length > MAX_TOTAL_BYTES) continue
    total += bytes.length
    const stem =
      String(p.name || "")
        .replace(/\.[A-Za-z0-9]{1,5}$/, "")
        .replace(/^\d+-/, "")
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "screen"
    out.push({ name: `${out.length + 1}-${stem}.${kind}`, kind, b64: p.b64 })
  }
  return out
}

export const previewFolder = (pr, sha) => `pr-${Number(pr)}/${String(sha).slice(0, 12)}`

// The part of the pull request body that shows them.
export function previewSection({ repo, branch, folder, names, title }) {
  if (!names.length) return ""
  const url = (n) => `https://github.com/${repo}/blob/${branch}/${folder}/${n}?raw=true`
  return [`## ${title}`, "", ...names.map((n) => `![${n}](${url(n)})`), ""].join("\n")
}

// The pr-<n> folders on the branch whose pull request is neither open nor closed lately.
//   dirs: the folder names; open: numbers of open PRs; recent: numbers closed within PRUNE_DAYS
export function staleFolders(dirs, open, recent) {
  const keep = new Set([...(open || []), ...(recent || [])].map(Number))
  return (dirs || []).filter((d) => {
    const n = Number(/^pr-(\d+)$/.exec(d)?.[1])
    return Number.isInteger(n) && n > 0 && !keep.has(n)
  })
}
