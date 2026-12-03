// The log of a failed CI job, for the executor's rework feedback. A check run and a commit
// status both link to where they ran; when that is a GitHub Actions run, of this repository or
// of another one (CI that runs in a mirror and reports back as a status), its log can be read.

// "https://github.com/o/r/actions/runs/7/job/9" -> { repo: "o/r", run: 7, job: 9 }; a link to
// the run alone gives job null. Anything else (another CI, another host) -> null.
export function actionsRef(url) {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/jobs?\/(\d+))?(?:[/?#]|$)/.exec(String(url || ""))
  // The repository goes into an API path: no "." or ".." as an owner or a name.
  if (!m || m[1].split("/").some((p) => /^\.+$/.test(p))) return null
  return { repo: m[1], run: Number(m[2]), job: m[3] ? Number(m[3]) : null }
}

// The end of a job log, which is where a failure is reported: without the timestamps GitHub puts
// in front of every line and without colour codes. -> text of at most `chars` characters.
export function logTail(text, { lines = 100, chars = 4000 } = {}) {
  const clean = String(text || "")
    .replace(/\r/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""))
  while (clean.length && !clean[clean.length - 1].trim()) clean.pop()
  // GitHub's own clean-up steps after the failure say nothing about it.
  const end = clean.findLastIndex((l) => /##\[error\]|Process completed with exit code [1-9]/.test(l))
  const upTo = end >= 0 ? clean.slice(0, end + 1) : clean
  const tail = upTo.slice(-lines).join("\n")
  return tail.length > chars ? `…${tail.slice(-chars)}` : tail
}
