// Bringing a pull request up to date with its base branch (merge.require_up_to_date). Pure.
//
// A pull request that is behind the base branch is not merged as it is: the tick asks GitHub
// to merge the base into its branch (the "Update branch" button) and merges only once CI is
// green on the new commit. That new commit has no review of its own, and a review is about
// a commit. The review of the commit before carries over to it when the new commit adds
// nothing but the base branch's own changes:
//   - the new head is a merge commit whose first parent is the reviewed commit and whose
//     second parent is on the base branch (merging any other branch in is new code);
//   - no file the base branch brought in is a file the pull request changes;
//   - the pull request's own changes (each file and its content) are the same as reviewed.
// Anything else (a person pushed, the base changed a file of the pull request, a list too long
// to compare) is reviewed again.

// GitHub lists at most this many files of a comparison; a list this long may be cut short.
export const COMPARE_FILES_MAX = 300

// A change made this long ago by the tick has not produced a new commit: it is asked for again.
export const UPDATE_RETRY_MS = 30 * 60000

const namesOf = (files) => new Set((files || []).flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))
const contentOf = (files) => new Map((files || []).map((f) => [f.filename, `${f.status || ""}:${f.sha || ""}:${f.previous_filename || ""}`]))

// reviewed: the reviewed commit; head: the new head; parents: [sha] of the new head;
// before / after: the pull request's files ({ filename, status, sha, previous_filename }) at
// the reviewed commit and at the new head, both compared with the base commit that was merged
// in; incoming: the files that merge brought in (reviewed commit ... new head); onBase: is the
// second parent part of the base branch's history.
// -> { ok: true } | { ok: false, why: "not-update" | "too-many" | "overlap" | "changed", files? }
export function carryOver({ reviewed, head, parents, onBase, before, after, incoming }) {
  if (!reviewed || !head || reviewed === head || !Array.isArray(parents) || parents.length !== 2 || parents[0] !== reviewed || onBase !== true) return { ok: false, why: "not-update" }
  if ([before, after, incoming].some((f) => !Array.isArray(f) || f.length >= COMPARE_FILES_MAX)) return { ok: false, why: "too-many" }
  const mine = namesOf(before)
  const touched = [...namesOf(incoming)].filter((f) => mine.has(f)).sort()
  if (touched.length) return { ok: false, why: "overlap", files: touched }
  const a = contentOf(before)
  const b = contentOf(after)
  if (a.size !== b.size || [...a].some(([k, v]) => b.get(k) !== v)) return { ok: false, why: "changed" }
  return { ok: true }
}
