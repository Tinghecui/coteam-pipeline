// The clock: start a round on GitHub from a machine of your own, unless one just ran.
import assert from "node:assert/strict"
import { test } from "node:test"
import { due, run, STUCK_MS, TEXT, TICK_WORKFLOW } from "../cli/roles/clock.mjs"
import { main } from "../cli/main.mjs"

const now = new Date("2026-03-01T12:00:00Z")
const ago = (minutes) => new Date(now.getTime() - minutes * 60000).toISOString()
const done = (minutes, o = {}) => ({ id: minutes, status: "completed", conclusion: "success", event: "schedule", created_at: ago(minutes), ...o })

test("due: nothing ran lately -> start; a recent round or one on its way -> not", () => {
  assert.deepEqual(due([], now, 20), { start: true, why: "due" })
  assert.deepEqual(due([done(45), done(200)], now, 20), { start: true, why: "due" })
  // rounds started by events count like any other
  assert.deepEqual(due([done(7, { event: "issue_comment" }), done(200)], now, 20), { start: false, why: "recent", minutes: 7 })
  assert.equal(due([done(20)], now, 20).start, true)
  assert.equal(due([done(19)], now, 20).start, false)
  assert.deepEqual(due([{ id: 9, status: "queued", created_at: ago(3) }, done(60)], now, 20), { start: false, why: "running", run: 9 })
  assert.deepEqual(due([{ id: 9, status: "in_progress", created_at: ago(12) }], now, 5), { start: false, why: "running", run: 9 })
})

test("due: a run that has been queued for longer than a round can last is not waited for", () => {
  const stuck = { id: 9, status: "queued", created_at: new Date(now.getTime() - STUCK_MS - 1000).toISOString() }
  assert.deepEqual(due([stuck, done(90)], now, 20), { start: true, why: "due" })
  // and it does not count as a recent round either
  assert.equal(due([stuck], now, 60).start, true)
})

function fake({ runs = [], branch = "trunk", failRuns = false, failStart = false } = {}) {
  const calls = []
  const gh = {
    repo: "acme/app",
    get: async (path) => {
      calls.push(["get", path])
      if (path.startsWith(`actions/workflows/${TICK_WORKFLOW}/runs`)) {
        if (failRuns) throw new Error("GET: 404 Not Found\nmore")
        return { workflow_runs: runs }
      }
      if (path === "/repos/acme/app") return { default_branch: branch }
      throw new Error(`unexpected ${path}`)
    },
    dispatch: async (workflow, ref, inputs) => {
      calls.push(["dispatch", workflow, ref, inputs])
      if (failStart) throw new Error("POST: 403 Resource not accessible")
    },
  }
  const lines = []
  return { gh, calls, lines, deps: { gh, now: () => now, log: (l) => lines.push(l) } }
}

test("run: starts pipeline-tick.yml on the default branch when a round is due", async () => {
  const f = fake({ runs: [done(45)] })
  assert.deepEqual(await run({}, f.deps), { ok: true, started: true, why: "due", ref: "trunk" })
  assert.deepEqual(f.calls.at(-1), ["dispatch", "pipeline-tick.yml", "trunk", {}])
  assert.deepEqual(f.lines, [TEXT.started("trunk")])
  // --ref: no question about the default branch
  const g = fake()
  assert.equal((await run({ ref: "main", every: 5 }, g.deps)).ref, "main")
  assert.deepEqual(g.calls.map((c) => c[0]), ["get", "dispatch"])
})

test("run: nothing is started when a round ran lately, is on its way, or with --dry", async () => {
  const recent = fake({ runs: [done(4)] })
  assert.deepEqual(await run({}, recent.deps), { ok: true, started: false, why: "recent" })
  assert.deepEqual(recent.lines, [TEXT.recent(4, 20)])
  const live = fake({ runs: [{ id: 77, status: "in_progress", created_at: ago(1) }] })
  assert.deepEqual(await run({ every: 1 }, live.deps), { ok: true, started: false, why: "running" })
  const dry = fake({ runs: [done(300)] })
  assert.deepEqual(await run({ dry: true }, dry.deps), { ok: true, started: false, why: "dry", ref: "trunk" })
  for (const f of [recent, live, dry]) assert.ok(!f.calls.some((c) => c[0] === "dispatch"))
})

test("run: says what is wrong when the runs cannot be read or the round cannot be started", async () => {
  await assert.rejects(run({}, fake({ failRuns: true }).deps), /could not read the runs of pipeline-tick\.yml.*404 Not Found\)$/)
  await assert.rejects(run({}, fake({ failStart: true }).deps), /needs "Actions: write".*403/)
  for (const every of [0, 1.5, 2000, NaN]) await assert.rejects(run({ every }, fake().deps), /--every must be a number of minutes/)
})

test("main: clock is a command, and asks for a repository and a token like status does", async () => {
  const errs = []
  const outs = []
  assert.equal(await main(["help"], { env: {}, out: (s) => outs.push(s), err: (s) => errs.push(s) }), 0)
  assert.match(outs.join("\n"), /clock \[--every MINUTES\]/)
  assert.equal(await main(["clock", "--every", "soon", "--repo", "acme/app"], { env: { PIPELINE_TOKEN: "x" }, out: () => {}, err: (s) => errs.push(s) }), 1)
  assert.match(errs.at(-1), /--every must be a number/)
})
