// models.strict: whether the writer and the reviewer of a change are independent is judged by
// the models they are expected to run: named in the config, and one model under two names only
// through models.aliases. What a reviewer's CLI reports is checked against that. A review that
// is not independent (the writer's model, or a report that contradicts what was expected) is no
// approval: its level is 2 at least and an owner releases that very commit. A rejection stands.
// Off by default: a config without it behaves as before.
// Run: node --test test/model-independence.test.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { DEFAULTS, loadConfig } from "../cli/core/config.mjs"
import { MAX_MODELS } from "../cli/core/handoff.mjs"
import { decisionComment, prReleaseItem } from "../cli/core/items.mjs"
import { parseMark } from "../cli/core/marks.mjs"
import { planTick } from "../cli/core/plan.mjs"
import * as reviewers from "../cli/core/reviewers.mjs"
import { claudeResult } from "../cli/io/claude.mjs"
import { codexResult } from "../cli/io/codex.mjs"
import { commandResult } from "../cli/io/command.mjs"
import { run } from "../cli/roles/review.mjs"

const HOME = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")
const HEAD = "a".repeat(40)
const NEWER = "e".repeat(40)
const REPO = "acme/app"
const NOW = new Date("2026-01-10T12:00:00Z")

const problemsOf = (text) => {
  try {
    loadConfig(text)
    return []
  } catch (e) {
    return e.problems || [e.message]
  }
}

// The writer is Claude Code on claude-opus-5-5 unless a config says otherwise.
const BASE = "version: 1\nmode: on\nowners: [ann]\nmerge:\n  auto_max_level: 1\n  default_after_hours: 24\n"
const strict = (agents, models, extra = "") => loadConfig(`${BASE}agents:\n${agents}models:\n${models}  strict: true\n${extra}`)
// one reviewer, Codex on gpt-6
const CODEX_REVIEWS = ["  executor: claude\n  reviewer: codex\n", "  executor: claude-opus-5-5\n  reviewer: gpt-6\n"]
// Codex writes, Claude Code reviews; the dated name Claude Code reports is listed as the same model
const CLAUDE_REVIEWS = ["  executor: codex\n  reviewer: claude\n", "  executor: gpt-6\n  reviewer: claude-sonnet-5\n  aliases:\n    claude-sonnet-5: [claude-sonnet-5-20261101]\n"]
// a chain: Codex first, Claude Code (the writer's own model) behind it
const CHAIN = "  executor: claude\n  reviewer:\n    - cli: codex\n      model: gpt-6\n    - cli: claude\n      model: claude-opus-5-5\n"
// the same, with a command of the team's own last
const CHAIN3 = `${CHAIN}    - command: .coteam/hooks/gem.sh\n      name: gem\n      model: gem-3\n`
// a command only
const COMMAND = "  executor: claude\n  reviewer:\n    - command: .coteam/hooks/second-opinion.sh\n      name: second\n      model: gem-3\n"
const WRITER = "  executor: claude-opus-5-5\n"

const codexOut = { at: "2026-01-10T11:55:00Z", role: "reviewer", agent: "codex", outcome: "unavailable", unavailable: "quota", turns: 0, usd: 0 }
const gemOut = { ...codexOut, agent: "gem", unavailable: "login" }

// ---------- the three kinds of result, as the adapters make them ----------

const verdict = (o = {}) => ({ verdict: "approve", level: 0, problems: [], followups: [], summary: "Fixes paging.", ...o })
const options = { ask: "Keep the old page size?", options: [{ what: "Keep it", pros: "small", cons: "none" }, { what: "Change it", pros: "x", cons: "y" }], recommend: 1 }
// cli/io/claude.mjs:91: the models are the keys of the result message's modelUsage (none: [])
const fromClaude = (out, used = ["claude-sonnet-5-20261101"]) => ({
  ...claudeResult([{ type: "result", subtype: "success", is_error: false, num_turns: 4, total_cost_usd: 0.2, ...(used ? { modelUsage: Object.fromEntries(used.map((m) => [m, {}])) } : {}), structured_output: out }], { rc: 0, maxTurns: 80 }),
  rc: 0,
})
// cli/io/codex.mjs:177: the model Codex was given (the config's), or "codex"
const fromCodex = (out, model) => {
  const raw = [{ type: "turn.started" }, { type: "item.completed", item: { id: "i", type: "agent_message", text: "{}" } }, { type: "turn.completed", usage: {} }].map((e) => JSON.stringify(e)).join("\n")
  return { ...codexResult(raw, { rc: 0, last: JSON.stringify(out), model }), rc: 0 }
}
// cli/io/command.mjs:59: the command's own `_usage.model`, else the model it was given
const fromCommand = (out, said, model) => ({ ...commandResult(JSON.stringify(said ? { ...out, _usage: { model: said } } : out), { rc: 0, model }), rc: 0 })

// ---------- GitHub, git and the agent, faked ----------

const pull = (o = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "Fix paging",
  body: "Fixes #12",
  labels: [],
  head: { sha: HEAD, ref: "pipeline/12-fix-paging", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO } },
  mergeable: true,
  mergeable_state: "clean",
  ...o,
})

// written: the ledger has the line of the executor run that pushed this head, expected to run
// models.executor (a day earlier, so it neither counts today nor ends a cooldown). false: only `ledger`.
function fake({ cfg, result, pr = pull(), ledger = [], now = NOW, written = true }) {
  const sha = pr.head.sha
  if (written) ledger = [{ at: "2026-01-09T09:00:00Z", role: "executor", agent: cfg.agents.executor, issue: 12, row: null, pr: pr.number, run: "40", outcome: "pr", turns: 9, usd: 1, model: cfg.models.executor, expected: cfg.models.executor, head: sha }, ...ledger]
  const calls = { writes: [], agent: [], ledger: [], log: [] }
  const gh = {
    repo: REPO,
    get(path) {
      if (path === "pulls/7") return pr
      if (path === "issues/12") return { number: 12, title: "Paging", body: "The last page is missing." }
      if (path.startsWith("labels/")) throw new Error("gh api failed (1): HTTP 404")
      throw new Error(`unexpected GET ${path}`)
    },
    list(path) {
      if (path === "issues/7/comments?per_page=100") return []
      throw new Error(`unexpected LIST ${path}`)
    },
    post(path, body) {
      calls.writes.push(["POST", path, body])
      return path.endsWith("/comments") ? { id: 900, html_url: "https://example.test/c/900" } : {}
    },
    patch: (path, body) => calls.writes.push(["PATCH", path, body]),
    put: (path, body) => calls.writes.push(["PUT", path, body]),
    del: (path) => calls.writes.push(["DELETE", path]),
  }
  const answer = (args) => {
    const a = args.join(" ")
    if (a.startsWith("rev-parse -q --verify refs/pipeline/merge^2")) return sha
    if (a === "rev-parse refs/pipeline/merge^1") return `${"b".repeat(40)}\n`
    if (a === "rev-parse refs/pipeline/merge") return `${"d".repeat(40)}\n`
    if (a.includes("--name-status")) return "M\0src/page.js\0"
    if (a.includes("--stat")) return " src/page.js | 4 ++--\n"
    if (a.startsWith("diff ")) return "diff --git a b\n"
    return ""
  }
  const git = ({ cwd }) => {
    const soft = (args) => ({ rc: 0, stdout: answer(args), stderr: "" })
    return { cwd, url: `https://github.test/${REPO}.git`, git: answer, try: soft, remote: answer, tryRemote: soft }
  }
  const io = {
    env: { GITHUB_RUN_ID: "55", GITHUB_REPOSITORY: REPO },
    now: () => now,
    log: (l) => calls.log.push(l),
    gh,
    makeGit: git,
    proc: { run: () => ({ rc: 0, stdout: "", stderr: "" }) },
    fs: { read: (p) => readFileSync(p, "utf8"), mkdtemp: (prefix) => `/tmp/${prefix}x1` },
    nonce: () => "n0nce",
    agent: async (opts) => (calls.agent.push(opts), result),
    ledger: { read: () => ledger, append: (e) => calls.ledger.push(e) },
    home: HOME,
    config: cfg,
    botLogin: "pipeline-bot",
  }
  const posted = (suffix) => calls.writes.filter(([m, p]) => m === "POST" && p.endsWith(suffix)).map((w) => w[2])
  const body = () => posted("issues/7/comments")[0]?.body || ""
  return { io, calls, body, mark: () => parseMark("review", body()), statuses: () => posted(`statuses/${sha}`), levelLabel: () => posted("issues/7/labels")[0]?.labels }
}
const review = async (o) => {
  const f = fake(o)
  return { f, r: await run({ pr: 7 }, f.io) }
}

// ---------- the config ----------

test("off by default: a config without models.strict loads as before, the same model on both sides included", () => {
  const c = loadConfig("version: 1\n")
  assert.deepEqual([c.models.strict, c.models.aliases], [false, {}])
  assert.deepEqual([DEFAULTS.models.strict, DEFAULTS.models.aliases], [false, {}])
  assert.deepEqual(problemsOf("version: 1\nmodels:\n  executor: claude-opus-5-5\n  reviewer: claude-opus-5-5\n"), [])
  assert.match(problemsOf("version: 1\nmodels:\n  strict: yes\n")[0], /^models\.strict: must be true or false/)
})

test("models.strict needs every expected model: the executor's, the reviewer's, each link's, a command's too", () => {
  const exec = problemsOf(`version: 1\nagents:\n  reviewer: codex\nmodels:\n  reviewer: gpt-6\n  strict: true\n`)
  assert.ok(exec.some((p) => p.startsWith("models.executor: models.strict needs the model the executor runs")), exec.join("\n"))
  const rev = problemsOf(`version: 1\nagents:\n  reviewer: codex\nmodels:\n  executor: claude-opus-5-5\n  strict: true\n`)
  assert.ok(rev.some((p) => p.startsWith("models.reviewer: models.strict needs the model the reviewer runs")), rev.join("\n"))
  const link = problemsOf(`version: 1\nagents:\n  executor: claude\n  reviewer:\n    - cli: codex\n      model: gpt-6\n    - command: .coteam/hooks/gem.sh\n      name: gem\nmodels:\n  executor: claude-opus-5-5\n  strict: true\n`)
  assert.ok(link.some((p) => p.startsWith("agents.reviewer: entry 2 (gem) names no model; models.strict needs the model each reviewer runs")), link.join("\n"))
  // all of them named: it loads
  assert.equal(strict(...CODEX_REVIEWS).models.strict, true)
  assert.equal(strict(COMMAND, WRITER).models.strict, true)
})

test("models.strict: the first reviewer may not be expected to run the writer's model, whatever its CLI or the name it goes by", () => {
  // the same CLI on another model: independent by model
  assert.equal(strict("  executor: claude\n  reviewer: claude\n", "  executor: claude-opus-5-5\n  reviewer: claude-sonnet-5\n").models.reviewer, "claude-sonnet-5")
  // the same name
  const same = problemsOf(`${BASE}agents:\n  executor: claude\n  reviewer: claude\nmodels:\n  executor: claude-opus-5-5\n  reviewer: claude-opus-5-5\n  strict: true\n`)
  assert.ok(same.some((p) => p.startsWith("models.strict: the first reviewer (claude) is expected to run claude-opus-5-5, the executor's model")), same.join("\n"))
  // another CLI, a name the alias map makes the writer's model: the CLI being another one changes nothing
  const alias = problemsOf(`${BASE}agents:\n  executor: claude\n  reviewer: codex\nmodels:\n  executor: claude-opus-5-5\n  reviewer: opus-gateway\n  strict: true\n  aliases:\n    claude-opus-5-5: [opus-gateway]\n`)
  assert.ok(alias.some((p) => p.startsWith("models.strict: the first reviewer (codex) is expected to run opus-gateway, the executor's model (claude-opus-5-5)")), alias.join("\n"))
  // a name the alias map does not list is another model, however alike the two look
  assert.equal(strict("  executor: claude\n  reviewer: claude\n", "  executor: claude-opus-5-5\n  reviewer: claude-opus-5-5-20261101\n").models.reviewer, "claude-opus-5-5-20261101")
  // a later link may be the writer's model: it only stands in
  assert.equal(strict(CHAIN, WRITER).models.strict, true)
})

test("models.aliases: a map of a model to a list of its other names; a name belongs to one model", () => {
  assert.match(problemsOf("version: 1\nmodels:\n  aliases: opus\n")[0], /^models\.aliases: must be a map of a model to the list of its other names/)
  assert.match(problemsOf("version: 1\nmodels:\n  aliases:\n    claude-opus-5-5: opus\n")[0], /^models\.aliases: claude-opus-5-5 must be a list of names/)
  assert.match(problemsOf("version: 1\nmodels:\n  aliases:\n    a-1: [x]\n    b-1: [x]\n")[0], /^models\.aliases: "x" is a name of both a-1 and b-1/)
  assert.match(problemsOf("version: 1\nmodels:\n  aliases:\n    a-1: [b-1]\n    b-1: [y]\n")[0], /^models\.aliases: "b-1" is a name of both a-1 and b-1/)
  assert.deepEqual(loadConfig("version: 1\nmodels:\n  aliases:\n    claude-opus-5-5: [opus, claude-opus-5-5-20261101]\n").models.aliases, { "claude-opus-5-5": ["opus", "claude-opus-5-5-20261101"] })
})

// ---------- the rule ----------

test("modelId and modelCheck: one model under two names only through the alias map; nothing reported is judged by what is expected", () => {
  const { modelId, modelCheck } = reviewers
  const aliases = { "claude-opus-5-5": ["opus", "claude-opus-5-5-20261101"] }
  assert.deepEqual(
    ["opus", " claude-opus-5-5-20261101 ", "claude-opus-5-5", "claude-opus-5-5-20270101", "Opus", "claude", "codex", ""].map((n) => modelId(n, aliases)),
    ["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5-20270101", "Opus", "claude", "codex", ""],
  )
  const check = (expected, reported) => modelCheck({ writer: "claude-opus-5-5", expected, reported, aliases }).held
  assert.equal(check("gpt-6", []), "")
  assert.equal(check("opus", []), "same")
  assert.equal(check("gpt-6", ["gpt-6"]), "")
  assert.equal(check("gpt-6", ["claude-opus-5-5-20261101"]), "conflict")
  assert.equal(check("gpt-6", ["gpt-6", "opus"]), "conflict")
  assert.equal(check("gpt-6", ["gpt-6-mini"]), "conflict")
  // a helper model next to the expected one contradicts nothing
  assert.equal(modelCheck({ writer: "gpt-6", expected: "claude-sonnet-5", reported: ["claude-sonnet-5", "claude-haiku-4-5"], aliases: {} }).held, "")
})

// ---------- the review ----------

test("three kinds of result: what Claude Code, Codex and a command report is checked against what was expected", async () => {
  // Claude Code reviews what Codex wrote; it reports a dated name the alias map knows, and a helper model
  const claude = await review({ cfg: strict(...CLAUDE_REVIEWS), result: fromClaude(verdict(), ["claude-sonnet-5-20261101", "claude-haiku-4-5"]) })
  assert.deepEqual([claude.r.verdict, claude.r.level, claude.r.state], ["approve", 0, "success"])
  assert.deepEqual(claude.f.mark().models, { writer: "gpt-6", reviewer: "claude", expected: "claude-sonnet-5", reported: ["claude-sonnet-5-20261101", "claude-haiku-4-5"], held: "" })
  assert.match(claude.f.body(), /\*\*Models\*\* \(`models\.strict`\): written by `gpt-6` \(configured\); reviewed by claude, expected to run `claude-sonnet-5` \(configured\); its CLI reported `claude-sonnet-5-20261101`, `claude-haiku-4-5` \(not verified\)\./)
  // Codex says the model it was given
  const codex = await review({ cfg: strict(...CODEX_REVIEWS), result: fromCodex(verdict(), "gpt-6") })
  assert.deepEqual([codex.r.state, codex.f.mark().models.reported, codex.f.mark().models.held], ["success", ["gpt-6"], ""])
  // a command that says it ran the writer's model: no approval, whatever it was configured as
  const cmd = await review({ cfg: strict(COMMAND, WRITER), result: fromCommand(verdict(), "claude-opus-5-5", "gem-3") })
  assert.deepEqual([cmd.r.verdict, cmd.r.level, cmd.r.state, cmd.r.waits], ["needs_human", 2, "pending", "owner"])
  const m = cmd.f.mark()
  assert.deepEqual([m.models.expected, m.models.reported, m.models.held], ["gem-3", ["claude-opus-5-5"], "conflict"])
  assert.match(m.models.why, /reported running claude-opus-5-5, the writer's model/)
  assert.match(cmd.f.body(), /\*\*Not taken as an independent approval\*\*: its CLI reported running claude-opus-5-5, the writer's model\./)
  assert.deepEqual(cmd.f.levelLabel(), ["level:2"])
  // a command that says nothing: the model it was given stands
  const quiet = await review({ cfg: strict(COMMAND, WRITER), result: fromCommand(verdict(), "", "gem-3") })
  assert.deepEqual([quiet.r.state, quiet.f.mark().models.reported], ["success", ["gem-3"]])
  // a report that names neither: not what was expected, no approval either
  const other = await review({ cfg: strict(...CODEX_REVIEWS), result: fromCodex(verdict(), "gpt-6-mini") })
  assert.deepEqual([other.r.verdict, other.r.state, other.f.mark().models.held], ["needs_human", "pending", "conflict"])
  assert.match(other.f.mark().models.why, /reported running gpt-6-mini, not the expected gpt-6/)
})

test("nothing reported and different models expected: the ordinary rules of the level apply", async () => {
  const zero = await review({ cfg: strict(...CLAUDE_REVIEWS), result: fromClaude(verdict(), null) })
  assert.deepEqual([zero.r.verdict, zero.r.level, zero.r.state, zero.f.mark().models.reported, zero.f.mark().models.held], ["approve", 0, "success", [], ""])
  assert.match(zero.f.body(), /its CLI reported no model: judged by the configured ones\./)
  // level 2 with options: a decision item whose recommendation applies by default, as before
  const two = await review({ cfg: strict(...CLAUDE_REVIEWS), result: fromClaude(verdict({ level: 2, ...options }), null) })
  assert.deepEqual([two.r.verdict, two.r.level, two.r.state, two.r.waits], ["approve", 2, "pending", null])
  assert.deepEqual([two.f.mark().recommend, two.f.mark().options.length], [1, 2])
})

test("the first reviewer cooling down and only the writer's model left: no approval, level 2, an owner releases this commit", async () => {
  const act = (extra = "") => strict(CHAIN, WRITER, `${extra}`)
  const cfg = act()
  cfg.merge.act_on_recommendation = true
  const same = await review({ cfg, ledger: [codexOut], result: fromClaude(verdict({ ...options }), []) })
  assert.equal(same.f.calls.agent[0].cli, "claude")
  assert.deepEqual([same.r.verdict, same.r.level, same.r.state, same.r.waits], ["needs_human", 2, "pending", "owner"])
  const m = same.f.mark()
  assert.deepEqual([m.verdict, m.level, m.waits, m.options, m.recommend], ["needs_human", 2, "owner", undefined, undefined])
  assert.deepEqual(m.models, { writer: "claude-opus-5-5", reviewer: "claude", expected: "claude-opus-5-5", reported: [], held: "same", why: m.models.why })
  assert.match(m.models.why, /expected to run the writer's model \(claude-opus-5-5\)/)
  assert.match(m.ask, /does not count as independent/)
  assert.deepEqual([same.f.statuses().at(-1).state, same.f.levelLabel()], ["pending", ["level:2"]])
  assert.ok(!/carried out right away|applies after/.test(same.f.body()))
  // a rejection stands, a question stays a question
  const no = await review({ cfg, ledger: [codexOut], result: fromClaude(verdict({ verdict: "reject", problems: [{ kind: "logic", where: "a.js", what: "off by one" }] }), []) })
  assert.deepEqual([no.r.verdict, no.r.state], ["reject", "failure"])
  const ask = await review({ cfg, ledger: [codexOut], result: fromClaude(verdict({ verdict: "needs_human", ask: "Which page size?" }), []) })
  assert.deepEqual([ask.r.verdict, ask.r.level, ask.r.waits, ask.f.mark().ask], ["needs_human", 2, "owner", "Which page size?"])
  // without models.strict the stand-in's approval stands, as before
  const off = loadConfig(`${BASE}agents:\n${CHAIN}models:\n${WRITER}`)
  const before = await review({ cfg: off, ledger: [codexOut], result: fromClaude(verdict(), []) })
  assert.deepEqual([before.r.verdict, before.r.state, before.f.mark().models], ["approve", "success", undefined])
})

test("the first reviewer cooling down: another model that can review now is asked before the writer's own", async () => {
  const cfg = strict(CHAIN3, WRITER)
  const gem = await review({ cfg, ledger: [codexOut], result: fromCommand(verdict(), "", "gem-3") })
  assert.deepEqual([gem.f.calls.agent[0].command, gem.f.calls.agent[0].model], [".coteam/hooks/gem.sh", "gem-3"])
  assert.deepEqual([gem.r.state, gem.f.mark().reviewer, gem.f.mark().instead_of], ["success", "gem", ["codex", "claude"]])
  assert.match(gem.f.body(), /standing in for codex \(cannot be used: quota, tried again after 2026-01-10T12:25:00Z\), claude \(cannot be used: same_model\)/)
  // that one cooling down too: the writer's model reviews, and an owner releases
  const left = await review({ cfg, ledger: [codexOut, gemOut], result: fromClaude(verdict(), []) })
  assert.deepEqual([left.f.calls.agent[0].cli, left.r.verdict, left.r.waits, left.f.mark().models.held], ["claude", "needs_human", "owner", "same"])
})

test("a person's pull request has no executor model: not judged by models", async () => {
  const cfg = strict(CHAIN, WRITER, "review:\n  people: true\n")
  const f = await review({ cfg, ledger: [codexOut], pr: pull({ head: { sha: HEAD, ref: "feature/paging", repo: { full_name: REPO } } }), result: fromClaude(verdict(), []) })
  assert.deepEqual([f.r.verdict, f.r.state, f.f.mark().people, f.f.mark().models], ["approve", "success", true, undefined])
})

test("a rework makes a new commit: it is judged again, by the reviewer that can review now", async () => {
  const cfg = strict(CHAIN, WRITER)
  const old = await review({ cfg, ledger: [codexOut], result: fromClaude(verdict(), []) })
  assert.equal(old.f.mark().models.held, "same")
  // 40 minutes on, Codex is back: the new commit gets an independent review and the ordinary rules
  const later = new Date(NOW.getTime() + 40 * 60000)
  const fresh = await review({ cfg, now: later, ledger: [codexOut], pr: pull({ head: { sha: NEWER, ref: "pipeline/12-fix-paging", repo: { full_name: REPO } } }), result: fromCodex(verdict(), "gpt-6") })
  assert.deepEqual([fresh.f.calls.agent[0].cli, fresh.r.sha, fresh.r.state, fresh.f.mark().models.held], ["codex", NEWER, "success", ""])
})

test("the writer's model is the one recorded for this very head: the ledger line of the run that pushed it, or, for a resolver's merge, of the head it merged", async () => {
  // The head was written while the base named claude-opus-5-5 for the executor. Since then the
  // base swapped: the executor runs gpt-6, and the first reviewer is claude on claude-opus-5-5.
  const cfg = strict("  executor: codex\n  reviewer:\n    - cli: claude\n      model: claude-opus-5-5\n    - command: .coteam/hooks/gem.sh\n      name: gem\n      model: gem-3\n", "  executor: gpt-6\n")
  const H1 = "1".repeat(40)
  const wrote = (o = {}) => ({ at: "2026-01-10T09:00:00Z", role: "executor", agent: "claude", issue: 12, row: null, pr: 7, run: "41", outcome: "pr", turns: 9, usd: 1, model: "claude-haiku-4-5", expected: "claude-opus-5-5", head: HEAD, ...o })
  const recorded = await review({ cfg, written: false, ledger: [wrote()], result: fromCommand(verdict(), "", "gem-3") })
  assert.deepEqual([recorded.f.calls.agent[0].command, recorded.r.state], [".coteam/hooks/gem.sh", "success"])
  assert.deepEqual([recorded.f.mark().models.writer, recorded.f.mark().reviewer, recorded.f.mark().instead_of], ["claude-opus-5-5", "gem", ["claude"]])
  // a rework by gpt-6 pushed this head; the run that opened the pull request pushed another one
  const reworked = await review({ cfg, written: false, ledger: [wrote({ head: H1 }), wrote({ at: "2026-01-10T10:00:00Z", outcome: "rework", expected: "gpt-6", head: HEAD })], result: fromClaude(verdict(), ["claude-opus-5-5"]) })
  assert.deepEqual([reworked.f.calls.agent[0].cli, reworked.f.mark().models.writer, reworked.f.mark().models.held], ["claude", "gpt-6", ""])
  // hooks.resolve_conflict merged the base into H1 and wrote nothing of its own: H1's writer
  const merged = [wrote({ head: H1 }), wrote({ at: "2026-01-10T10:00:00Z", outcome: "rework", by: "hook", turns: 0, expected: "gpt-6", head: HEAD, from: H1 })]
  const hook = await review({ cfg, written: false, ledger: merged, result: fromCommand(verdict(), "", "gem-3") })
  assert.deepEqual([hook.f.calls.agent[0].command, hook.f.mark().models.writer, hook.r.state], [".coteam/hooks/gem.sh", "claude-opus-5-5", "success"])
})

test("models.strict with no record of who wrote this head: an approval is put to an owner, a rejection stands; without models.strict nothing changes", async () => {
  const cfg = strict(CHAIN, WRITER)
  const H1 = "1".repeat(40)
  const line = (o = {}) => ({ at: "2026-01-10T09:00:00Z", role: "executor", agent: "claude", issue: 12, row: null, pr: 7, run: "41", outcome: "pr", turns: 9, usd: 1, model: "claude-opus-5-5", expected: "claude-opus-5-5", head: HEAD, ...o })
  const missing = {
    // the rework that pushed this head could not write its line: the head before it does not stand in
    "only an older head": [line({ head: H1 })],
    "a line from before heads were recorded": [line({ head: undefined })],
    "another pull request's": [line({ pr: 8 })],
    "a resolver's merge of a head with no line": [line({ outcome: "rework", by: "hook", turns: 0, from: H1 })],
    none: [],
  }
  for (const [name, ledger] of Object.entries(missing)) {
    const { f, r } = await review({ cfg, written: false, ledger, result: fromCodex(verdict(), "gpt-6") })
    assert.deepEqual([r.verdict, r.level, r.state, r.waits], ["needs_human", 2, "pending", "owner"], name)
    assert.deepEqual([f.mark().models.writer, f.mark().models.held], ["", "unknown"], name)
    assert.match(f.body(), /not on record/, name)
  }
  const no = await review({ cfg, written: false, ledger: [], result: fromCodex(verdict({ verdict: "reject", problems: [{ kind: "logic", where: "a.js", what: "off by one" }] }), "gpt-6") })
  assert.deepEqual([no.r.verdict, no.r.state], ["reject", "failure"])
  const off = await review({ cfg: loadConfig(`${BASE}agents:\n${CHAIN}models:\n${WRITER}`), written: false, ledger: [], result: fromCodex(verdict(), "gpt-6") })
  assert.deepEqual([off.r.verdict, off.r.state, off.f.mark().models], ["approve", "success", undefined])
})

test("the writer's model reported after eight others, or among names said many times, is still a conflict; a report too long to check is no approval; the comment shows eight", async () => {
  // Codex (gpt-6) writes; Claude Code on claude-sonnet-5 reviews
  const cfg = strict("  executor: codex\n  reviewer: claude\n", "  executor: gpt-6\n  reviewer: claude-sonnet-5\n")
  const helpers = Array.from({ length: 8 }, (_, i) => `helper-${i}`)
  const ninth = await review({ cfg, result: fromClaude(verdict(), ["claude-sonnet-5", ...helpers, "gpt-6"]) })
  assert.deepEqual([ninth.r.verdict, ninth.r.state, ninth.f.mark().models.held, ninth.f.mark().models.why], ["needs_human", "pending", "conflict", ninth.f.mark().models.why])
  assert.match(ninth.f.mark().models.why, /gpt-6, the writer's model/)
  assert.equal(ninth.f.mark().models.reported.length, 8)
  const many = Array.from({ length: MAX_MODELS + 1 }, (_, i) => `helper-${i}`)
  const long = await review({ cfg, result: fromClaude(verdict(), ["claude-sonnet-5", ...many]) })
  assert.deepEqual([long.r.verdict, long.r.state, long.f.mark().models.held], ["needs_human", "pending", "conflict"])
  assert.match(long.f.mark().models.why, /more models than can be checked/)
  // a short report of the expected model and its helpers: the ordinary rules
  const fine = await review({ cfg, result: fromClaude(verdict(), ["claude-sonnet-5", ...helpers]) })
  assert.deepEqual([fine.r.state, fine.f.mark().models.held], ["success", ""])
})

test("a gateway command that reports the writer's model by its provider/model name is no approval", async () => {
  const cfg = strict("  executor: claude\n  reviewer:\n    - command: .coteam/hooks/gw.sh\n      name: gw\n      model: openai/gpt-6\n", "  executor: claude-opus-5-5\n  aliases:\n    claude-opus-5-5: [anthropic/claude-opus-5-5]\n")
  const writer = await review({ cfg, result: fromCommand(verdict(), "anthropic/claude-opus-5-5", "openai/gpt-6") })
  assert.deepEqual([writer.r.verdict, writer.r.state, writer.f.mark().models.reported, writer.f.mark().models.held], ["needs_human", "pending", ["anthropic/claude-opus-5-5"], "conflict"])
  // the one expected, by the same kind of name: the ordinary rules of the level
  const expected = await review({ cfg, result: fromCommand(verdict(), "openai/gpt-6", "openai/gpt-6") })
  assert.deepEqual([expected.r.state, expected.f.mark().models.reported, expected.f.mark().models.held], ["success", ["openai/gpt-6"], ""])
})

// ---------- what the tick makes of it ----------

const PNOW = new Date("2026-11-16T04:00:00Z")
const ago = (minutes) => new Date(PNOW.getTime() - minutes * 60000).toISOString()
let nextId = 5000
const comment = (body, at = ago(60)) => ({ id: nextId++, body, created_at: at, updated_at: at, user: { login: "bot" } })
const ownStatus = (state, at = ago(30)) => ({ context: "pipeline/review", state, created_at: at, updated_at: at })
const prOf = (sha, o = {}) => ({ number: 40, title: "PR 40", body: "", draft: false, node_id: "N40", labels: [], head: { ref: "pipeline/1-x", sha }, mergeable: true, mergeable_state: "clean", comments: [], statuses: [], checkRuns: [{ name: "test", status: "completed", conclusion: "success" }], approved: null, ...o })
const tickCfg = (merge = {}) => ({ ...DEFAULTS, mode: "on", owners: ["ann"], merge: { ...DEFAULTS.merge, auto_max_level: 1, default_after_hours: 24, ...merge } })
const tick = (prs, config = tickCfg(), items = []) => planTick({ issues: [], prs, closedPrs: [], items, ledger: [], runs: { fix: [], review: [] }, maintainers: [], markAuthors: ["bot"], repoHasChecks: null, refsDone: {} }, config, PNOW)
const opened = (p) => p.openItems.map((i) => [i.kind, i.cause, i.pr])
// The comment and the status the review of the writer's own model leaves on HEAD.
const heldReview = async () => {
  const { f } = await review({ cfg: strict(CHAIN, WRITER), ledger: [codexOut], result: fromClaude(verdict({ ...options }), []) })
  return { body: f.body(), state: f.statuses().at(-1).state }
}

test("the tick: a review of the writer's own model is a pr-release item, never a pr-ask; nothing applies by default or at once", async () => {
  const held = await heldReview()
  for (const merge of [{}, { act_on_recommendation: true }, { auto_max_level: 2 }]) {
    const p = tick([prOf(HEAD, { comments: [comment(held.body)], statuses: [ownStatus(held.state)] })], tickCfg(merge))
    assert.deepEqual([opened(p), p.applyDefaults, p.merge], [[["pr-release", "needs_human", 40]], [], []], JSON.stringify(merge))
  }
})

test("the tick: an old success status does not release a review of the writer's own model; an owner's word on this commit does", async () => {
  const held = await heldReview()
  const on = (comments, statuses = [ownStatus("success", ago(90))]) => tick([prOf(HEAD, { comments: [comment(held.body), ...comments], statuses })])
  const old = on([])
  assert.deepEqual([old.merge, opened(old)], [[], [["pr-release", "needs_human", 40]]])
  // released by an owner, for this commit: merged
  const said = (how, sha = HEAD) => comment(decisionComment({ item: 901, key: "A", by: how === "default" ? "" : "ann", action: "merge", sha, how }), ago(20))
  assert.deepEqual(on([said("answer")]).merge.map((x) => x.pr), [40])
  assert.deepEqual(on([said("label")]).merge.map((x) => x.pr), [40])
  // by default, or for another commit: not
  assert.deepEqual(on([said("default")]).merge, [])
  assert.deepEqual(on([said("answer", NEWER)]).merge, [])
  // the usual way: the review's own pending status, the owner answers the item and it merges in that round
  const thePr = prOf(HEAD, { comments: [comment(held.body)], statuses: [ownStatus(held.state)] })
  const item = { number: 901, ...prReleaseItem({ pr: thePr, cause: "needs_human", issue: 1 }), state: "open", created_at: ago(50), user: { login: "bot" } }
  const answered = tick([thePr], tickCfg(), [{ ...item, comments: [{ id: nextId++, body: "A", created_at: ago(10), updated_at: ago(10), user: { login: "ann" } }] }])
  assert.deepEqual([answered.applyAnswers.map((a) => [a.item, a.effect]), answered.merge.map((x) => [x.pr, x.by])], [[[901, "merge"]], [[40, "answer"]]])
  assert.deepEqual(tick([thePr], tickCfg(), [{ ...item, comments: [] }]).merge, [])
})

test("the tick: a review of the writer's own model is not carried over to a commit that only merged the base in", async () => {
  const held = await heldReview()
  const upToDate = tickCfg({ require_up_to_date: true })
  const carry = (mark, status) => ({ from: HEAD, ok: true, mark, status })
  // the earlier commit was released by an owner: that does not release this one
  const p = tick([prOf(NEWER, { comments: [comment(held.body)], behind: 0, carry: carry(parseMark("review", held.body), { state: "success", description: "Released by ann (#901)" }) })], upToDate)
  assert.deepEqual([p.carry, p.merge, p.dispatchReview.map((d) => d.pr)], [[], [], [40]])
  assert.ok(p.notes.some((n) => /does not carry over \(that review did not count as independent of the writer's model\)/.test(n)), p.notes.join("\n"))
  // an independent review carries over as before
  const fine = parseMark("review", held.body)
  const q = tick([prOf(NEWER, { comments: [], behind: 0, carry: carry({ ...fine, verdict: "approve", level: 1, models: { ...fine.models, held: "" } }, { state: "success", description: "approved" }) })], upToDate)
  assert.deepEqual(q.carry.map((c) => [c.pr, c.from, c.sha]), [[40, HEAD, NEWER]])
})

test("the tick: after a rework the new commit waits for its own review; the old one's says nothing about it", async () => {
  const held = await heldReview()
  const p = tick([prOf(NEWER, { comments: [comment(held.body)], statuses: [] })])
  assert.deepEqual([p.merge, p.openItems, p.dispatchReview.map((d) => d.pr)], [[], [], [40]])
})
