// Feature requests (labels.feature): the ask role reads the request read-only and either asks
// one question back on the request or drafts a spec issue of its own, linked both ways and
// without the work label (cli/core/features.mjs). The fixtures under test/fixtures/feature/
// are what a spec has to pass; the tick and the role run together against an in-memory GitHub,
// as in ask.test.mjs.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ASK_WORKFLOW, askKey, claimBody, planAsks } from "../cli/core/asks.mjs"
import { DEFAULTS, loadConfig } from "../cli/core/config.mjs"
import { checkFeature, featureBy, findSpec, isGeneratedSpec, renderSpec, validateFeature, wayOf } from "../cli/core/features.mjs"
import { findMarks, parseMark } from "../cli/core/marks.mjs"
import { FIX_WORKFLOW, planTick } from "../cli/core/plan.mjs"
import { ALWAYS_FORBIDDEN, forbiddenHits } from "../cli/core/policy.mjs"
import { checkSpec, parseSpec } from "../cli/core/spec.mjs"
import { useLocale } from "../cli/core/text.mjs"
import { main } from "../cli/main.mjs"
import { agent as askAgent, prepare as askPrepare, publish as askPublish, run as ask } from "../cli/roles/ask.mjs"
import { callersOf, neededLabels } from "../cli/roles/doctor.mjs"
import { run as fix } from "../cli/roles/fix.mjs"
import { run as tick } from "../cli/roles/tick.mjs"

const HOME = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "")
const FIXTURES = `${HOME}/test/fixtures/feature`
const REPO = "acme/app"
const BOT = "coteam-pipeline[bot]"
const OWNER = "ann"
const MINUTE = 60000
const SHA = "c0ffee".padEnd(40, "0")
const clone = (v) => (v === undefined ? v : structuredClone(v))
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
const fixture = (name) => readFileSync(`${FIXTURES}/${name}.md`, "utf8")
const isForbidden = (path) => forbiddenHits({ forbidden: ALWAYS_FORBIDDEN }, [{ path, status: "A" }]).length > 0
const inLocale = (name, fn) => {
  useLocale(name)
  try {
    return fn()
  } finally {
    useLocale("en")
  }
}

const config = (over = {}) =>
  structuredClone({
    ...DEFAULTS,
    mode: "on",
    owners: [OWNER],
    board: false,
    ...over,
    labels: { ...DEFAULTS.labels, feature: "feature", ...over.labels },
    authorize: { ...DEFAULTS.authorize, ...over.authorize },
    limits: { ...DEFAULTS.limits, ...over.limits },
  })

const BRIEF = [
  "**In one sentence**: A switch in the settings keeps a draft on the device it was written on.",
  "**Background**: Today a draft shows up on every device you are signed in on.",
  "**Why**: Someone wrote half a message at work and their family saw it on the home tablet.",
  "**Options considered**",
  "",
  "| | Option | Pros | Cons |",
  "| --- | --- | --- | --- |",
  "| **A (chosen)** | A switch, off by default | Nobody loses today's behaviour | One more setting |",
  "| B | Never share drafts | Simple | People who want them shared lose that |",
  "",
  "**Who decided**: The owner, in the discussion on the request.",
  "**If it goes wrong**: At worst drafts stop showing up on the other devices; reverting the pull requests brings back today's behaviour.",
  "**How to verify**: Sign in on two devices and write a draft on one; it shows up on the other only with the switch on.",
].join("\n")
// What the agent hands back for a request that has everything (prompts/feature.schema.json).
const draftOutput = (over = {}) => ({
  question: "",
  missing: [],
  title: "Keep a draft on the device it was written on",
  summary: BRIEF,
  requirement: 'People want to keep a draft on the device they wrote it on ("I do not want my family to read my half-written messages").',
  criteria: ["The account stores the switch, off by default (test `stores_draft_switch`).", "With the switch off, a draft is not sent to other devices (test `keeps_draft_local`)."],
  decisions: [{ text: "The switch is off by default.", source: "the owner's comment on the request" }],
  out_of_scope: ["The mobile app."],
  current: ["Every draft is sent to every device (`src/sync/drafts.js:40`, `pushDraft`)."],
  open: [],
  rows: [
    { what: "Server: store the switch", where: ["src/server/account.js"], depends: [], verify: "test stores_draft_switch; criterion 1" },
    { what: "Sync: keep a draft local while the switch is off", where: ["src/sync/drafts.js"], depends: [1], verify: "test keeps_draft_local; criterion 2" },
  ],
  risks: [],
  ...over,
})
const clarifyOutput = (question = "Should the switch be on or off for people who already share drafts?") => ({ ...draftOutput(), question, missing: ["decision"] })

// ---------- the format a spec has to pass ----------

const REFUSED = {
  "split-only": [/"## Acceptance criteria" is missing or empty/, /"## Summary" is missing/],
  "empty-criteria": [/"## Acceptance criteria" is missing or empty/],
  "open-questions": [/"## Open questions" is not empty/],
  cycle: [/forms a cycle: rows 1, 2/],
  "forbidden-path": [/Row 1: "Where" names `\.github\/workflows\/drafts\.yml`/],
  "bad-header": [/header needs the columns/],
}
const REFUSED_ZH = {
  "split-only": [/「## 完成标准」没有或者是空的/, /没有「## 给人看的」/],
  "empty-criteria": [/「## 完成标准」没有或者是空的/],
  "open-questions": [/「## 待定」还没清空/],
  cycle: [/成环了：第 1、2 行/],
  "forbidden-path": [/第 1 行的「改哪里」写了 `\.github\/workflows\/drafts\.yml`/],
  "bad-header": [/表头要有「#」「做什么」「要先做完」三列/],
}

test("fixtures: the complete spec passes in English and in Chinese; a split table alone, empty criteria, open questions, a cycle, a forbidden path and a wrong header are refused", () => {
  for (const [suffix, refused, lang] of [["", REFUSED, "en"], [".zh", REFUSED_ZH, "zh"]])
    inLocale(lang, () => {
      const valid = fixture(`valid${suffix}`)
      assert.deepEqual(checkSpec(valid, { isForbidden }), [], lang)
      assert.deepEqual(checkFeature(valid, { isForbidden }), [], lang)
      assert.deepEqual(parseSpec(valid).rows.map((r) => [r.n, r.deps]), [[1, []], [2, [1]]], lang)
      for (const [name, whys] of Object.entries(refused)) {
        const problems = checkFeature(fixture(`${name}${suffix}`), { isForbidden })
        assert.ok(problems.length, `${lang} ${name} passed`)
        for (const why of whys) assert.ok(problems.some((p) => why.test(p)), `${lang} ${name}: ${problems.join(" | ")}`)
      }
    })
})

test("checkFeature: besides checkSpec, every row names a path in backticks and says how to verify it", () => {
  const valid = fixture("valid")
  const noPath = valid.replace("| 2 | Sync: keep a draft local while the switch is off | `src/sync/drafts.js` |", "| 2 | Sync: keep a draft local while the switch is off | the sync code |")
  const noCheck = valid.replace("| 1 | test keeps_draft_local; criterion 2 |", "| 1 |  |")
  assert.deepEqual(checkSpec(noPath), [])
  assert.deepEqual(checkSpec(noCheck), [])
  assert.match(checkFeature(noPath).join("\n"), /Row 2: "Where" names no path/)
  assert.match(checkFeature(noCheck).join("\n"), /Row 2: "How to verify" is empty/)
  inLocale("zh", () => assert.match(checkFeature(noPath).join("\n"), /第 2 行的「改哪里」没有写路径/))
})

test("main: spec check passes the complete fixture", async () => {
  const lines = []
  // In a folder without .coteam/pipeline.yml: the config of a checkout is loaded, and with it
  // its language, which would stay switched for the tests after this one.
  const code = await main(["spec", "check", "valid.md"], { out: (s) => lines.push(s), err: (s) => lines.push(s), env: {}, cwd: FIXTURES })
  assert.equal(code, 0, lines.join("\n"))
  assert.deepEqual(lines, ["The spec has no problems."])
})

// ---------- the agent's draft, rendered by the pipeline ----------

const KEY = { repo: REPO, origin: 5, event: 77 }

test("validateFeature: a question, something missing or an open question is one clarification; a draft without a source for a decision, a path or a check for a row is refused", () => {
  assert.equal(validateFeature(clarifyOutput("Which devices?")).clarify, "Which devices?")
  assert.match(validateFeature({ ...draftOutput(), missing: ["goal"] }).clarify, /goal/)
  assert.match(validateFeature({ ...draftOutput(), open: ["On by default for teams?"] }).clarify, /On by default for teams\?/)
  assert.ok(validateFeature(draftOutput()).draft)
  assert.match(validateFeature(null).invalid, /no answer/)
  assert.match(validateFeature(draftOutput({ decisions: [{ text: "Off by default.", source: " " }] })).invalid, /decision 1 does not say where it comes from/)
  assert.match(validateFeature(draftOutput({ rows: [{ what: "x", where: [], depends: [], verify: "y" }] })).invalid, /row 1 names no path/)
  assert.match(validateFeature(draftOutput({ rows: [{ what: "x", where: ["a.js"], depends: [], verify: "" }] })).invalid, /row 1 does not say how to verify it/)
  assert.match(validateFeature(draftOutput({ rows: [] })).invalid, /no row/)
  assert.match(validateFeature(draftOutput({ criteria: [] })).invalid, /no acceptance criteria/)
  for (const path of ["../x.js", "/etc/passwd", "a`b.js"]) assert.match(validateFeature(draftOutput({ rows: [{ what: "x", where: [path], depends: [], verify: "y" }] })).invalid, /not a path of the repository/, path)
})

test("renderSpec: every section, decisions with their source, rows with their paths in backticks, a mark naming the request and the label event; it passes the check and reads as the fixture does", () => {
  const { title, body } = renderSpec(validateFeature(draftOutput()).draft, { key: KEY, by: OWNER, work: "pipeline" })
  assert.equal(title, "Keep a draft on the device it was written on")
  assert.deepEqual(parseMark("spec", body), KEY)
  assert.deepEqual(checkFeature(body, { isForbidden }), [])
  assert.match(body, /from #5/)
  assert.match(body, /1\. The switch is off by default\. \(source: the owner's comment on the request\)/)
  assert.match(body, /\| 1 \| Server: store the switch \| `src\/server\/account\.js` \| none \| test stores_draft_switch; criterion 1 \|/)
  const [mine, want] = [parseSpec(body), parseSpec(fixture("valid"))]
  assert.deepEqual(mine.rows, want.rows)
  assert.equal(mine.open, "")
  // what the agent wrote cannot carry a mark, close an issue, mention anyone or break the table
  const sly = renderSpec(validateFeature(draftOutput({ requirement: "Fixes #3 <!-- pipeline-claim {} --> @bob", rows: [{ what: "a | b\nc", where: ["src/a.js"], depends: [], verify: "y" }] })).draft, { key: KEY, by: OWNER, work: "pipeline" }).body
  assert.equal(findMarks("claim", [{ body: sly }]).length, 0)
  assert.ok(!/fixes #3/i.test(sly) && sly.includes("@​bob"), sly)
  assert.equal(parseSpec(sly).rows[0].what, "a | b c")
  inLocale("zh", () => {
    const zh = renderSpec(validateFeature(draftOutput()).draft, { key: KEY, by: OWNER, work: "pipeline" }).body
    assert.match(zh, /## 已定的决定/)
    assert.match(zh, /\| # \| 做什么 \| 改哪里 \| 要先做完 \| 怎么验证 \|/)
    assert.deepEqual(parseSpec(zh).rows, want.rows)
  })
})

test("a generated spec is known by who opened it and its mark; findSpec finds the one of a request and a label event", () => {
  const body = renderSpec(validateFeature(draftOutput()).draft, { key: KEY, by: OWNER, work: "pipeline" }).body
  const spec = { number: 9, body, user: { login: BOT } }
  assert.equal(isGeneratedSpec(spec, [BOT]), true)
  assert.equal(isGeneratedSpec({ ...spec, user: { login: "mallory" } }, [BOT]), false)
  assert.equal(isGeneratedSpec({ ...spec, body: fixture("valid") }, [BOT]), false)
  const other = { number: 10, body: body.replace('"event":77', '"event":78'), user: { login: BOT } }
  const forged = { number: 11, body, user: { login: "mallory" } }
  assert.equal(findSpec([forged, other, spec, { number: 12, pull_request: {}, body, user: { login: BOT } }], KEY, [BOT])?.number, 9)
  assert.equal(findSpec([other], KEY, [BOT]), null)
})

// ---------- config and the tick's part ----------

test("config: labels.feature and authorize.feature.people are off by default; a label used twice, no owners, or people without the label are refused", () => {
  const base = loadConfig("version: 1\n")
  assert.deepEqual([base.labels.feature, base.authorize.feature], ["", { people: [] }])
  const on = loadConfig("version: 1\nowners: [ann]\nlabels:\n  feature: feature\nauthorize:\n  feature:\n    people: [bob]\n")
  assert.deepEqual([on.labels.feature, on.authorize.feature.people], ["feature", ["bob"]])
  assert.throws(() => loadConfig('version: 1\nowners: [ann]\nlabels:\n  ask: question\n  feature: "question"\n'), /labels\.feature: "question" is already used by labels\.ask/)
  assert.throws(() => loadConfig("version: 1\nlabels:\n  feature: feature\n"), /labels\.feature: .*owners is empty/)
  assert.throws(() => loadConfig("version: 1\nowners: [ann]\nauthorize:\n  feature:\n    people: [bob]\n"), /authorize\.feature\.people: .*labels\.feature/)
})

test("featureBy and wayOf: an owner or a login of authorize.feature.people drafts; ask and feature on one issue are one way too many", () => {
  const ev = (by) => [{ id: 7, label: "feature", by, bot: false, at: "2026-12-16T09:00:00Z" }]
  assert.equal(featureBy(config(), { labels: ["feature"], labeled: ev(OWNER) }, [BOT]).ok, true)
  assert.match(featureBy(config(), { labels: ["feature"], labeled: ev("bob") }, [BOT]).reason, /@bob, who may not ask for a spec/)
  assert.equal(featureBy(config({ authorize: { feature: { people: ["bob"] } } }), { labels: ["feature"], labeled: ev("bob") }, [BOT]).ok, true)
  // the ask label's people are not the feature label's
  assert.equal(featureBy(config({ labels: { ask: "question" }, authorize: { ask: { people: ["bob"] } } }), { labels: ["feature"], labeled: ev("bob") }, [BOT]).ok, false)
  const cfg = config({ labels: { ask: "question" } })
  assert.deepEqual([wayOf(cfg, ["question"]), wayOf(cfg, ["feature"]), wayOf(cfg, ["feature", "question"]), wayOf(cfg, ["bug"])], ["ask", "feature", "both", ""])
  assert.equal(wayOf(config({ labels: { feature: "" } }), ["feature"]), "")
})

test("planAsks: a feature request is claimed and sent to the ask role; one that is also work, or also a question, waits with a note", () => {
  const at = "2026-12-16T09:00:00Z"
  const now = new Date("2026-12-16T09:05:00Z")
  const q = (n, labels = ["feature"]) => ({ number: n, title: `F ${n}`, labels, repo: REPO, labeled: [{ id: 100 + n, label: "feature", by: OWNER, bot: false, at }, { id: 200 + n, label: "question", by: OWNER, bot: false, at }], comments: [] })
  const state = (asks) => ({ asks, ledger: [], maintainers: [], markAuthors: [BOT] })
  const p = planAsks(state([q(1)]), config(), now)
  assert.deepEqual(p.dispatch.map((d) => [d.issue, d.event]), [[1, 101]])
  const [claim, dispatch] = p.dispatch[0].actions
  assert.deepEqual(parseMark("ask", claim.body), { repo: REPO, issue: 1, event: 101 })
  assert.match(claim.body, /a spec is to be drafted/i)
  assert.deepEqual(dispatch, { do: "dispatch", workflow: ASK_WORKFLOW, inputs: { issue: "1", event: "101" } })
  const work = planAsks(state([q(1, ["feature", "pipeline"])]), config(), now)
  assert.deepEqual(work.dispatch, [])
  assert.match(work.notes.join("\n"), /#1 carries both "feature" and a work label/)
  const both = planAsks(state([q(1, ["feature", "question"])]), config({ labels: { ask: "question" } }), now)
  assert.deepEqual(both.dispatch, [])
  assert.match(both.notes.join("\n"), /#1 carries both "question" and "feature"/)
  // without labels.feature the label means nothing
  assert.deepEqual(planAsks(state([q(1)]), config({ labels: { feature: "" } }), now), { dispatch: [], notes: [] })
})

test("a feature request is never handed to the executor: the tick does not dispatch it, and fix started by hand refuses it; without labels.feature nothing changes", async () => {
  const NOW = new Date("2026-12-16T12:00:00Z")
  const issue = { number: 5, title: "Keep drafts local", body: "Please.", labels: ["pipeline", "feature"], state_reason: null, created_at: "2026-12-16T09:00:00Z", comments: [] }
  const state = { issues: [issue], prs: [], closedPrs: [], items: [], ledger: [], runs: { fix: [], review: [] }, maintainers: [], markAuthors: [BOT], repoHasChecks: null, refsDone: {} }
  const on = planTick(clone(state), config(), NOW)
  assert.deepEqual(on.dispatchFix, [])
  assert.match(on.notes.join("\n"), /#5 carries both "feature" and a work label/)
  assert.deepEqual(planTick(clone(state), config({ labels: { feature: "" } }), NOW).dispatchFix.map((d) => d.issue), [5])

  const posted = []
  const io = {
    config: config(),
    env: { GITHUB_RUN_ID: "9" },
    now: () => NOW,
    log: () => {},
    gh: {
      get: (p) => (p === "issues/5" ? { number: 5, title: "Keep drafts local", body: "Please.", state: "open", labels: [{ name: "pipeline" }, { name: "feature" }] } : assert.fail(`GET ${p}`)),
      list: (p) => (/comments/.test(p) ? [] : assert.fail(`LIST ${p}`)),
      post: (p, b) => (posted.push([p, b.body]), { id: 1 }),
    },
    makeGit: () => assert.fail("git was used"),
    agent: () => assert.fail("the agent ran"),
    ledger: { read: () => [], append: () => assert.fail("a ledger line") },
    botLogin: BOT,
  }
  const res = await fix({ issue: 5 }, io)
  assert.deepEqual([res.outcome, res.why, res.permanent], ["skipped", "feature", true])
  assert.match(res.reason, /#5 is a feature request/)
  assert.deepEqual(posted.map(([p, b]) => [p, parseMark("skip", b)?.why]), [["issues/5/comments", "feature"]])
})

test("doctor: with labels.feature its label is one to create and the ask caller is needed; without it neither", () => {
  const named = (cfg) => neededLabels(cfg).filter((l) => l.name === "feature")
  assert.equal(named(config()).length, 1)
  assert.deepEqual(named(config({ labels: { feature: "" } })), [])
  assert.ok(callersOf(config()).some((c) => c.file === "pipeline-ask.yml"))
  assert.ok(!callersOf(config({ labels: { feature: "" } })).some((c) => c.file === "pipeline-ask.yml"))
})

// ---------- the tick and the role on one in-memory GitHub ----------

function world({ cfg = config() } = {}) {
  let clock = Date.parse("2026-12-16T09:00:00Z")
  let nextNumber = 1
  let nextId = 1000
  let nextEvent = 5000
  let nextRun = 300
  const now = () => iso(clock)
  const w = { cfg, issues: new Map(), comments: new Map(), events: new Map(), runs: [], ledger: [], calls: [], roleRuns: [], ticks: [], logs: [], failPatch: null, script: () => ({ output: draftOutput() }), advance: (ms) => (clock += ms) }
  const thread = (n) => {
    if (!w.comments.has(n)) w.comments.set(n, [])
    return w.comments.get(n)
  }
  const labelNames = (i) => i.labels.map((l) => l.name)
  const need = (n) => {
    const i = w.issues.get(Number(n))
    if (!i) throw new Error(`gh api failed (1): HTTP 404 Not Found (issue ${n})`)
    return i
  }
  const event = (n, kind, name, login) => {
    if (!w.events.has(n)) w.events.set(n, [])
    w.events.get(n).push({ id: nextEvent++, event: kind, label: { name }, actor: { login }, created_at: now() })
  }
  const ghAs = (login) => {
    const read = (path) => {
      const [p, query = ""] = String(path).split("?")
      const q = new URLSearchParams(query)
      let m
      if (p === "issues") {
        const state = q.get("state") || "open"
        return [...w.issues.values()].filter((i) => (state === "all" || i.state === state) && (!q.get("labels") || labelNames(i).includes(q.get("labels"))) && (!q.get("since") || i.updated_at >= q.get("since")))
      }
      if ((m = /^issues\/(\d+)$/.exec(p))) return need(m[1])
      if ((m = /^issues\/(\d+)\/comments$/.exec(p))) return thread(Number(m[1]))
      if ((m = /^issues\/(\d+)\/events$/.exec(p))) return w.events.get(Number(m[1])) || []
      if (p === "pulls") return []
      if ((m = /^actions\/workflows\/([\w.-]+)\/runs$/.exec(p))) return { workflow_runs: w.runs.filter((r) => r.workflow === m[1]).toReversed() }
      if (p === `commits/${cfg.base}`) return { sha: SHA }
      if (p === "/user") return { login }
      throw new Error(`gh api failed (1): HTTP 404 Not Found (${path})`)
    }
    return {
      repo: REPO,
      get: (path) => clone(read(path)),
      list: (path) => clone(read(path)),
      post(path, body) {
        let m
        if ((m = /^issues\/(\d+)\/comments$/.exec(path))) {
          need(m[1])
          const c = { id: nextId++, body: String(body.body), created_at: now(), updated_at: now(), user: { login } }
          thread(Number(m[1])).push(c)
          return clone(c)
        }
        if (path === "issues") {
          const i = { number: nextNumber++, title: body.title, body: body.body || "", state: "open", labels: [], user: { login }, created_at: now(), updated_at: now() }
          w.issues.set(i.number, i)
          for (const name of body.labels || []) {
            i.labels.push({ name })
            event(i.number, "labeled", name, login)
          }
          return clone(i)
        }
        if ((m = /^issues\/(\d+)\/labels$/.exec(path))) {
          const i = need(m[1])
          for (const name of body.labels) {
            if (labelNames(i).includes(name)) continue
            i.labels.push({ name })
            event(i.number, "labeled", name, login)
          }
          return clone(i.labels)
        }
        throw new Error(`fake GitHub: no route for POST ${path}`)
      },
      patch(path, body) {
        if (w.failPatch?.(path)) throw new Error("gh api failed (1): HTTP 502 Bad Gateway")
        const m = /^issues\/comments\/(\d+)$/.exec(path)
        if (!m) throw new Error(`fake GitHub: no route for PATCH ${path}`)
        for (const list of w.comments.values())
          for (const c of list)
            if (c.id === Number(m[1])) {
              if (c.user.login !== login) throw new Error("gh api failed (1): HTTP 403 not the author")
              Object.assign(c, { body: body.body, updated_at: now() })
              return clone(c)
            }
        throw new Error(`gh api failed (1): HTTP 404 (comment ${m[1]})`)
      },
      del(path) {
        const m = /^issues\/(\d+)\/labels\/(.+)$/.exec(path)
        if (!m) throw new Error(`fake GitHub: no route for DELETE ${path}`)
        const i = need(m[1])
        const name = decodeURIComponent(m[2])
        i.labels = i.labels.filter((l) => l.name !== name)
        event(i.number, "unlabeled", name, login)
      },
      dispatch(workflow, ref, inputs = {}) {
        if (ref !== cfg.base) throw new Error(`gh api failed (1): HTTP 422 no ref ${ref}`)
        w.runs.push({ id: nextRun++, workflow, status: "queued", conclusion: null, created_at: now(), display_title: workflow, inputs: { ...inputs } })
      },
    }
  }
  w.gh = ghAs(BOT)
  w.as = (login) => {
    const gh = ghAs(login)
    return {
      open: (title, body, labels = []) => gh.post("issues", { title, body, labels }).number,
      comment: (n, body) => gh.post(`issues/${n}/comments`, { body }),
      label: (n, name) => gh.post(`issues/${n}/labels`, { labels: [name] }),
      unlabel: (n, name) => gh.del(`issues/${n}/labels/${encodeURIComponent(name)}`),
    }
  }
  const makeGit = ({ cwd }) => {
    const git = (args) => {
      const a = args.join(" ")
      if (/^(init -q|checkout -q --detach refs\/pipeline\/ask)$/.test(a)) return ""
      if (a.startsWith("fetch ") && a.endsWith(`+${SHA}:refs/pipeline/ask`)) return ""
      throw new Error(`fake git: unexpected command: git ${a}`)
    }
    return { url: `https://github.test/${REPO}.git`, cwd, git, remote: git, try: git, tryRemote: git }
  }
  let tmp = 0
  w.io = (env = {}) => ({
    env: { GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: "https://github.test", ...env },
    now: () => new Date(clock),
    log: (line) => w.logs.push(line),
    gh: w.gh,
    makeGit,
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), write: () => {}, mkdtemp: (prefix) => `/tmp/${prefix}${++tmp}` },
    agent: async (o) => {
      w.calls.push(o)
      const r = w.script(o)
      return { ok: true, rc: 0, output: r.output, usage: { turns: 3, usd: 0.05, models: ["m-review"] } }
    },
    ledger: { read: () => clone(w.ledger), append: (e) => w.ledger.push(clone(e)) },
    nonce: () => "n0nce",
    home: HOME,
    config: cfg,
    botLogin: BOT,
  })
  w.runAsk = async (issue, eventId, runId = nextRun++) => {
    const out = await ask({ issue, event: eventId }, w.io({ GITHUB_RUN_ID: String(runId) }))
    w.roleRuns.push(out)
    return out
  }
  // One round: the tick, then every ask run it queued. Nothing else is ever run here.
  w.round = async () => {
    const res = await tick({}, w.io({ GITHUB_RUN_ID: String(nextRun++) }))
    w.ticks.push(res)
    assert.deepEqual(res.failures, [], "the tick could not carry out its own plan")
    for (const r of w.runs.filter((x) => x.status === "queued" && x.workflow === ASK_WORKFLOW)) {
      w.advance(MINUTE)
      Object.assign(r, { status: "in_progress", display_title: `pipeline-ask #${r.inputs.issue}` })
      const out = await w.runAsk(Number(r.inputs.issue), Number(r.inputs.event), r.id)
      Object.assign(r, { status: "completed", conclusion: out.ok ? "success" : "failure" })
    }
    w.advance(MINUTE)
    return res
  }
  w.mine = (n) => thread(n).filter((c) => c.user.login === BOT)
  w.specs = () => [...w.issues.values()].filter((i) => parseMark("spec", i.body))
  w.fixRuns = () => w.runs.filter((r) => r.workflow === FIX_WORKFLOW)
  w.fingerprint = () => JSON.stringify({ issues: [...w.issues.values()].map((i) => [i.number, i.state, labelNames(i), i.body]), comments: [...w.comments.entries()], runs: w.runs.length, ledger: w.ledger.length })
  return w
}
const outcomeOf = (c) => parseMark("ask", c.body)?.outcome

test("in-memory GitHub: a complete request gets one spec issue of its own, linked both ways, without the work label; more rounds add nothing; the executor is never dispatched", async () => {
  const w = world()
  const n = w.as("carol").open("Keep drafts local", "I do not want my family to read my half-written messages. Off by default, says the owner.")
  w.as(OWNER).label(n, "feature")
  await w.round()
  const [spec] = w.specs()
  assert.ok(spec, w.logs.join("\n"))
  assert.equal(w.specs().length, 1)
  assert.deepEqual([spec.user.login, spec.labels], [BOT, []])
  const labeled = w.events.get(n).findLast((e) => e.event === "labeled")
  assert.deepEqual(parseMark("spec", spec.body), { repo: REPO, origin: n, event: labeled.id })
  assert.match(spec.body, new RegExp(`from #${n}\\b`))
  assert.deepEqual(checkFeature(spec.body, { isForbidden }), [])
  // the request: the tick's reservation, and the claim of the run it dispatched, now the link to the spec
  const [, link] = w.mine(n)
  assert.equal(w.mine(n).length, 2)
  assert.deepEqual(parseMark("ask", link.body), { repo: REPO, issue: n, event: labeled.id, run: String(w.runs[0].id), outcome: "drafted", spec: spec.number })
  assert.match(link.body, new RegExp(`#${spec.number}\\b`))
  assert.match(link.body, /"pipeline" label/)
  // the agent read the request with read-only tools and the feature schema
  assert.equal(w.calls.length, 1)
  assert.deepEqual([w.calls[0].tag, w.calls[0].tools], ["feature", "readonly"])
  assert.deepEqual(JSON.parse(w.calls[0].schema).required.toSorted(), Object.keys(draftOutput()).toSorted())
  assert.match(w.calls[0].prompt, /I do not want my family/)
  assert.deepEqual(w.ledger.map((e) => [e.role, e.issue, e.outcome]), [["ask", n, "drafted"]])

  const before = w.fingerprint()
  for (let k = 0; k < 3; k++) await w.round()
  assert.equal(w.fingerprint(), before)
  assert.deepEqual([w.calls.length, w.fixRuns().length], [1, 0])
})

test("in-memory GitHub: a request that leaves a decision open is asked once per label event; the label put on again, with the answer, drafts the spec", async () => {
  const w = world()
  const n = w.as("carol").open("Keep drafts local", "I do not want my family to read my half-written messages.")
  w.as(OWNER).label(n, "feature")
  w.script = () => ({ output: clarifyOutput() })
  for (let k = 0; k < 4; k++) await w.round()
  assert.equal(w.calls.length, 1)
  const asked = w.mine(n).filter(outcomeOf)
  assert.deepEqual(asked.map(outcomeOf), ["clarify"])
  assert.match(asked[0].body, /Should the switch be on or off/)
  assert.match(asked[0].body, /take the "feature" label off and put it on again/)
  assert.deepEqual([w.specs().length, w.fixRuns().length], [0, 0])
  assert.deepEqual(w.ledger.map((e) => e.outcome), ["clarify"])

  w.as(OWNER).comment(n, "Off by default.")
  w.advance(MINUTE)
  w.as(OWNER).unlabel(n, "feature")
  w.as(OWNER).label(n, "feature")
  w.script = () => ({ output: draftOutput() })
  await w.round()
  assert.equal(w.calls.length, 2)
  assert.match(w.calls[1].prompt, /Off by default\./)
  assert.match(w.calls[1].prompt, /Should the switch be on or off/)
  assert.deepEqual(w.mine(n).filter(outcomeOf).map(outcomeOf), ["clarify", "drafted"])
  assert.equal(w.specs().length, 1)
  for (let k = 0; k < 2; k++) await w.round()
  assert.deepEqual([w.calls.length, w.specs().length, w.fixRuns().length], [2, 1, 0])
})

test("in-memory GitHub: the spec is opened and linking it back fails; run again, there is still one spec issue, the request links to it, and the executor is never dispatched", async () => {
  const w = world()
  const n = w.as("carol").open("Keep drafts local", "Off by default, says the owner.")
  w.as(OWNER).label(n, "feature")
  let fail = true
  w.failPatch = (path) => path.startsWith("issues/comments/") && fail
  await w.round()
  assert.equal(w.specs().length, 1)
  assert.equal(w.roleRuns[0].ok, false)
  assert.deepEqual(w.mine(n).map(outcomeOf), [undefined, undefined])
  // the same workflow run again (re-run): it goes on with its own claim
  fail = false
  const ev = parseMark("ask", w.mine(n)[1].body).event
  const again = await w.runAsk(n, ev, w.runs[0].id)
  assert.equal(again.outcome, "drafted", JSON.stringify(again))
  assert.equal(w.specs().length, 1)
  assert.equal(w.calls.length, 1, "the agent is not paid for twice")
  assert.deepEqual(w.mine(n).map((c) => [outcomeOf(c), parseMark("ask", c.body).spec]), [[undefined, undefined], ["drafted", w.specs()[0].number]])
  // and another run (by hand): nothing new
  const before = w.fingerprint()
  assert.equal((await w.runAsk(n, ev)).outcome, "skipped")
  for (let k = 0; k < 2; k++) await w.round()
  assert.equal(w.fingerprint().replace(/"runs":\d+/, ""), before.replace(/"runs":\d+/, ""))
  assert.deepEqual([w.specs().length, w.fixRuns().length], [1, 0])
})

test("in-memory GitHub: two runs started by hand for one request: the later one stands down, in the words of a feature request; the earlier one drafts the spec and links it", async () => {
  const w = world()
  const n = w.as("carol").open("Keep drafts local", "Off by default, says the owner.")
  w.as(OWNER).label(n, "feature")
  const event = w.events.get(n).findLast((e) => e.event === "labeled").id
  // run B reads, claims and reads back between run A's read and run A's claim
  let b = null
  const io = w.io({ GITHUB_RUN_ID: "401" })
  const post = (path, body) => {
    b ??= askPrepare({ issue: n, event }, w.io({ GITHUB_RUN_ID: "402" }))
    return io.gh.post(path, body)
  }
  const a = await ask({ issue: n, event }, { ...io, gh: { ...io.gh, post } })
  assert.equal(a.outcome, "skipped")
  assert.equal(b.go, true)
  const order = JSON.parse(JSON.stringify(b.order))
  const res = askPublish(order, JSON.stringify(await askAgent(order, w.io())), w.io({ GITHUB_RUN_ID: "402" }))
  assert.equal(res.outcome, "drafted", JSON.stringify(res))
  const [claim, released] = w.mine(n)
  assert.deepEqual([outcomeOf(claim), parseMark("ask", claim.body).spec], ["drafted", w.specs()[0].number])
  assert.deepEqual(parseMark("ask", released.body), { repo: REPO, issue: n, event, run: "401", released: true })
  assert.match(released.body, /No spec was drafted from this request/)
  assert.doesNotMatch(released.body, /This question was not answered/)
  assert.equal(w.specs().length, 1)
})

test("in-memory GitHub: the run the tick dispatched and a run started by hand for one request: one drafts, the other stops before the agent; one spec", async () => {
  const w = world()
  const n = w.as("carol").open("Keep drafts local", "Off by default, says the owner.")
  w.as(OWNER).label(n, "feature")
  const event = w.events.get(n).findLast((e) => e.event === "labeled").id
  // the tick's reservation, then both runs prepare before either publishes
  w.gh.post(`issues/${n}/comments`, { body: claimBody(askKey(REPO, n, event), OWNER, "feature") })
  const a = askPrepare({ issue: n, event }, w.io({ GITHUB_RUN_ID: "301" }))
  const b = askPrepare({ issue: n, event }, w.io({ GITHUB_RUN_ID: "302" }))
  assert.deepEqual([a.go, b.go], [true, false])
  const order = JSON.parse(JSON.stringify(a.order))
  const res = askPublish(order, JSON.stringify(await askAgent(order, w.io())), w.io({ GITHUB_RUN_ID: "301" }))
  assert.equal(res.outcome, "drafted", JSON.stringify(res))
  assert.deepEqual([w.specs().length, w.calls.length], [1, 1])
})

test("in-memory GitHub: the ask label put on a feature request while it was drafted: no spec is opened, the run is in the ledger", async () => {
  const w = world({ cfg: config({ labels: { ask: "question" } }) })
  const n = w.as("carol").open("Keep drafts local", "Off by default, says the owner.")
  w.as(OWNER).label(n, "feature")
  const event = w.events.get(n).findLast((e) => e.event === "labeled").id
  const io = w.io({ GITHUB_RUN_ID: "301" })
  const first = askPrepare({ issue: n, event }, io)
  assert.equal(first.go, true)
  const order = JSON.parse(JSON.stringify(first.order))
  const result = JSON.stringify(await askAgent(order, io))
  w.as(OWNER).label(n, "question")
  const res = askPublish(order, result, io)
  assert.deepEqual([res.outcome, res.reason], ["skipped", `"question" and "feature" were both put on meanwhile`])
  assert.deepEqual([w.specs().length, w.ledger.map((e) => e.outcome)], [0, ["stale"]])
})

test("in-memory GitHub: a draft that does not pass the check is not opened; a request labelled by someone not allowed is not read", async () => {
  let w = world()
  let n = w.as("carol").open("Keep drafts local", "Also change the CI.")
  w.as(OWNER).label(n, "feature")
  w.script = () => ({ output: draftOutput({ rows: [{ what: "CI", where: [".github/workflows/ci.yml"], depends: [], verify: "it runs" }] }) })
  await w.round()
  assert.equal(w.specs().length, 0)
  assert.deepEqual(w.mine(n).map(outcomeOf), [undefined, "failed"])
  assert.match(w.mine(n)[1].body, /\.github\/workflows\/ci\.yml/)

  w = world()
  n = w.as("mallory").open("Keep drafts local", "Please.")
  w.as("mallory").label(n, "feature")
  for (let k = 0; k < 2; k++) await w.round()
  assert.deepEqual([w.mine(n), w.calls, w.specs()], [[], [], []])
  assert.match(w.ticks.flatMap((t) => t.notes).join("\n"), /@mallory, who may not ask for a spec/)
})

test("in-memory GitHub: without labels.feature a label of that name is nobody's business: nothing is read, written or run", async () => {
  const w = world({ cfg: config({ labels: { feature: "" } }) })
  const n = w.as("carol").open("Keep drafts local", "Please.")
  w.as(OWNER).label(n, "feature")
  for (let k = 0; k < 2; k++) await w.round()
  assert.deepEqual([w.mine(n), w.calls, w.runs, w.specs()], [[], [], [], []])
})
