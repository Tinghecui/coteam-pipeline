// Releases: which tags count, which one is the newest, the next version, the notes. Pure.
//
// `release.track` is a tag pattern ("v*"; `*` is any run of characters). Of the tags it
// matches, those that end in a version (1.2.3, optionally -something) count and the highest
// version is the newest release; tags without a version are ignored. A merged pull request
// is released once the newest release contains its merge commit.
//
// `release.tag`: after each round that merged pipeline pull requests, the tick tags the newest
// merge commit and publishes a GitHub Release: the patch number goes up by one, or the minor
// / major number when one of the pull requests carries labels.release_minor / release_major.

const VERSION = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

// The tag pattern in force: release.track, or "<prefix>*" when the pipeline tags itself; "" = off.
export function trackOf(config) {
  const r = config.release || {}
  if (r.track) return r.track
  return r.tag ? `${r.prefix || ""}*` : ""
}

export function globMatch(glob, name) {
  const re = new RegExp(`^${String(glob).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`)
  return re.test(String(name))
}

// { major, minor, patch, pre } | null, from the end of the tag.
export function versionOf(tag) {
  const m = VERSION.exec(String(tag || ""))
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" } : null
}

// <0, 0, >0 like a sort comparator; a pre-release comes before its release.
export function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.pre === b.pre ? 0 : !a.pre ? 1 : !b.pre ? -1 : a.pre < b.pre ? -1 : 1)
}

// The newest release among the tag names that match the pattern; null when there is none.
export function newestTag(tags, glob) {
  let best = null
  for (const t of tags || []) {
    if (!globMatch(glob, t)) continue
    const v = versionOf(t)
    if (v && (!best || compareVersions(v, best.v) > 0)) best = { t, v }
  }
  return best ? best.t : null
}

// The tag of the next release: the newest one bumped by "major" | "minor" | "patch".
// No release yet: <prefix>0.1.0 (<prefix>1.0.0 when a major one is asked for).
export function nextTag(latest, bump, prefix = "v") {
  const v = latest ? versionOf(latest) : null
  if (!v) return `${prefix}${bump === "major" ? "1.0.0" : "0.1.0"}`
  // a pre-release is followed by its own release
  if (v.pre && bump === "patch") return `${prefix}${v.major}.${v.minor}.${v.patch}`
  if (bump === "major") return `${prefix}${v.major + 1}.0.0`
  if (bump === "minor") return `${prefix}${v.major}.${v.minor + 1}.0`
  return `${prefix}${v.major}.${v.minor}.${v.patch + 1}`
}

// The biggest bump the pull requests' labels ask for.
export function bumpOf(prs, labels) {
  const has = (l) => prs.some((p) => (p.labels || []).includes(l))
  return labels.release_major && has(labels.release_major) ? "major" : labels.release_minor && has(labels.release_minor) ? "minor" : "patch"
}
