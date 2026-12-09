// A clock of your own: `main.mjs clock`, run from cron or a timer on any machine that is
// always on. GitHub starts scheduled workflows late and drops some; on a busy day the
// half-hourly round of the dispatcher may run only once or twice. This command asks GitHub
// to start a round (a workflow_dispatch of pipeline-tick.yml) unless one ran a moment ago or
// is about to. The round itself still runs on GitHub, one at a time, with the bot's own
// credentials: this machine needs nothing but a token that may start a workflow, and holds
// no state.
export const TICK_WORKFLOW = "pipeline-tick.yml"
// A round has a 15 minute ceiling. A run that has been "queued" or "running" for longer than
// this is not one to wait for.
export const STUCK_MS = 30 * 60 * 1000
const RUNS = 20

export const TEXT = {
  badEvery: (v) => `clock: --every must be a number of minutes from 1 to 1440, got "${v}"`,
  running: (id) => `a round is waiting or running (run ${id}); nothing started`,
  recent: (min, every) => `the last round started ${min} minute${min === 1 ? "" : "s"} ago, less than ${every}; nothing started`,
  started: (ref) => `started a round on ${ref}`,
  wouldStart: (ref) => `a round is due; --dry, so nothing started (it would run on ${ref})`,
  noWorkflow: (file, why) => `clock: could not read the runs of ${file}; is the pipeline installed in this repository, and may the token read Actions? (${why})`,
  noStart: (why) => `clock: GitHub refused to start the round; the token needs "Actions: write" on this repository (${why})`,
}

const firstLine = (e) => String(e?.message || e).split("\n")[0].slice(0, 300)

// runs: the newest runs of pipeline-tick.yml as GitHub lists them. -> { start, why, run?, minutes? }
// Rounds that events started count like any other: the clock only fills the gaps.
export function due(runs, now, everyMin) {
  const t = now.getTime()
  const age = (r) => t - Date.parse(r.created_at || "")
  const live = (runs || []).find((r) => r.status !== "completed" && age(r) < STUCK_MS)
  if (live) return { start: false, why: "running", run: live.id }
  const newest = (runs || []).filter((r) => r.status === "completed" || age(r) < STUCK_MS).reduce((m, r) => Math.min(m, age(r)), Infinity)
  if (newest < everyMin * 60000) return { start: false, why: "recent", minutes: Math.max(0, Math.floor(newest / 60000)) }
  return { start: true, why: "due" }
}

// opts: { every (minutes, default 20), ref (default: the repository's default branch), dry }
export async function run(opts, { gh, now = () => new Date(), log = () => {} }) {
  const every = opts.every === undefined || opts.every === null ? 20 : Number(opts.every)
  if (!Number.isInteger(every) || every < 1 || every > 1440) throw new Error(TEXT.badEvery(opts.every))
  let runs
  try {
    runs = (await gh.get(`actions/workflows/${TICK_WORKFLOW}/runs?per_page=${RUNS}`))?.workflow_runs || []
  } catch (e) {
    throw new Error(TEXT.noWorkflow(TICK_WORKFLOW, firstLine(e)))
  }
  const d = due(runs, now(), every)
  if (!d.start) {
    log(d.why === "running" ? TEXT.running(d.run) : TEXT.recent(d.minutes, every))
    return { ok: true, started: false, why: d.why }
  }
  // A workflow_dispatch runs the file as it is on the ref it names: the default branch,
  // which is also where the events and the schedule take it from.
  const ref = String(opts.ref || "").trim() || (await gh.get(`/repos/${gh.repo}`))?.default_branch || "main"
  if (opts.dry) {
    log(TEXT.wouldStart(ref))
    return { ok: true, started: false, why: "dry", ref }
  }
  try {
    await gh.dispatch(TICK_WORKFLOW, ref, {})
  } catch (e) {
    throw new Error(TEXT.noStart(firstLine(e)))
  }
  log(TEXT.started(ref))
  return { ok: true, started: true, why: "due", ref }
}
