// A chain of reviewers (agents.reviewer as a list) and a reviewer that is a command.
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { AGENT_CLIS, DEFAULTS, loadConfig } from "../cli/core/config.mjs"
import { commandName, firstCli, pickReviewer, reviewerChain, reviewerProblem, reviewersCooldown } from "../cli/core/reviewers.mjs"
import { runAgent } from "../cli/io/agent.mjs"
import { commandAdapter, commandOf, commandResult, TEMPFAIL } from "../cli/io/command.mjs"
import { machineProblem } from "../cli/io/machine.mjs"

const now = new Date("2026-03-01T12:00:00Z")
const ago = (minutes) => new Date(now.getTime() - minutes * 60000).toISOString()
const problemsOf = (text) => {
  try {
    loadConfig(text)
  } catch (e) {
    return e.problems
  }
  return []
}
const CHAIN = "agents:\n  reviewer:\n    - command: .coteam/hooks/gem-review.sh\n      name: gem\n      model: gem-3\n      runs_on: [self-hosted, gem]\n    - cli: claude\n      model: big-model\n"

test("agents.reviewer: one CLI as before, or a chain of reviewers", () => {
  assert.deepEqual(reviewerChain(DEFAULTS), [{ name: "claude", cli: "claude", model: "", runsOn: [] }])
  assert.deepEqual(reviewerChain({ agents: { reviewer: "codex" }, models: { reviewer: "m" } }), [{ name: "codex", cli: "codex", model: "m", runsOn: [] }])
  const c = loadConfig(CHAIN)
  assert.deepEqual(reviewerChain(c), [
    { name: "gem", command: ".coteam/hooks/gem-review.sh", model: "gem-3", runsOn: ["self-hosted", "gem"] },
    { name: "claude", cli: "claude", model: "big-model", runsOn: [] },
  ])
  assert.deepEqual(firstCli(c), { name: "claude", cli: "claude", model: "big-model", runsOn: [] })
  // a command without a name goes by its file name; one label may be written without a list
  assert.equal(commandName(".coteam/hooks/Gem_Review.sh --fast"), "gem_review")
  assert.deepEqual(reviewerChain({ agents: { reviewer: [{ command: "/opt/x/second-opinion", runs_on: "mac" }] } }), [{ name: "second-opinion", command: "/opt/x/second-opinion", model: "", runsOn: ["mac"] }])
})

test("agents.reviewer: what a chain may not be", () => {
  const bad = (v, re) => assert.match(reviewerProblem(v, AGENT_CLIS), re, JSON.stringify(v))
  bad("gemini", /must be one of: claude, codex, or a list/)
  bad([], /or a list of reviewers/)
  bad(["claude"], /entry 1 must be a reviewer/)
  bad([{ cli: "claude", command: "x" }], /either cli or command/)
  bad([{ model: "m" }], /either cli or command/)
  bad([{ cli: "gemini" }], /cli must be one of/)
  bad([{ cli: "claude", name: "main" }], /a cli goes by its own name/)
  bad([{ command: "x\ny" }], /on one line/)
  bad([{ command: "review", name: "Bad Name" }], /name must be lowercase/)
  bad([{ command: "/opt/123" }], /give the command a name/)
  bad([{ command: "/opt/claude" }], /cannot be named claude/)
  bad([{ cli: "claude" }, { cli: "claude" }], /already a reviewer called claude/)
  bad([{ command: "a", runs_on: ["ok", "not ok"] }], /runs_on must be/)
  bad([{ command: "a", minutes: 5 }], /unknown key "minutes"/)
  bad(Array.from({ length: 6 }, (_, i) => ({ command: `c${i}`, name: `c${i}` })), /more than 5/)
  assert.equal(reviewerProblem([{ command: "a b c", name: "abc" }, { cli: "codex" }], AGENT_CLIS), "")
  // through the config: the path of the problem, and the checks that look across keys
  assert.ok(problemsOf("agents:\n  reviewer:\n    - cli: gemini\n").some((p) => p.startsWith("agents.reviewer: entry 1")))
  assert.ok(problemsOf(`${CHAIN}models:\n  reviewer: some-model\n`).some((p) => p.startsWith("models.reviewer: agents.reviewer is a chain")))
  assert.ok(problemsOf("agents:\n  reviewer:\n    - command: a\n      name: gem\nanswers:\n  agent: true\n").some((p) => p.startsWith("answers.agent:")))
  // independent: judged by the first link
  assert.ok(problemsOf("review:\n  independent: true\nagents:\n  reviewer:\n    - cli: claude\n").some((p) => p.startsWith("review.independent")))
  assert.deepEqual(problemsOf(`review:\n  independent: true\n${CHAIN}`), [])
})

const un = (agent, minutes, o = {}) => ({ at: ago(minutes), role: "reviewer", agent, outcome: "unavailable", unavailable: "login", turns: 0, usd: 0, ...o })
const ok = (agent, minutes) => ({ at: ago(minutes), role: "reviewer", agent, outcome: "approve", turns: 5, usd: 0.1 })

test("pickReviewer: the first link that is not cooling down; back to it when its time is up", () => {
  const chain = reviewerChain(loadConfig(CHAIN))
  assert.deepEqual(pickReviewer(chain, [], now), { link: chain[0], index: 0, last: false, skipped: [] })
  // could not be used five minutes ago: the next one reviews, and says whose place it takes
  const p = pickReviewer(chain, [un("gem", 5)], now)
  assert.deepEqual([p.link.name, p.index, p.last], ["claude", 1, true])
  assert.deepEqual(p.skipped, [{ name: "gem", reason: "login", until: ago(-25).replace(".000Z", "Z") }])
  // half an hour later it is asked again (one review finds out whether it is back)
  assert.equal(pickReviewer(chain, [un("gem", 31)], now).link.name, "gem")
  // a review it did since clears the cooldown; the executor's entries for another CLI do not matter
  assert.equal(pickReviewer(chain, [un("gem", 5), ok("gem", 2)], now).link.name, "gem")
  assert.equal(pickReviewer(chain, [{ ...un("claude", 5), role: "executor" }], now).link.name, "gem")
  // everything cooling: the last link is named (the tick holds reviews then, see reviewersCooldown)
  const all = pickReviewer(chain, [un("gem", 5), un("claude", 3)], now)
  assert.deepEqual([all.link.name, all.skipped.length], ["claude", 1])
})

test("reviewersCooldown: reviews wait only when every link is cooling down", () => {
  const chain = reviewerChain(loadConfig(CHAIN))
  assert.equal(reviewersCooldown(chain, [un("gem", 5)], now), null)
  assert.equal(reviewersCooldown(chain, [], now), null)
  const c = reviewersCooldown(chain, [un("gem", 5), un("claude", 20)], now)
  assert.deepEqual([c.agent, c.cooling], ["claude", true])
})

test("commandOf: a file of the repository or a program of the machine, never a path that climbs out", () => {
  assert.deepEqual(commandOf(".coteam/hooks/r.sh --fast -x", "/work/repo"), { bin: "/work/repo/.coteam/hooks/r.sh", args: ["--fast", "-x"] })
  assert.deepEqual(commandOf("/opt/tools/review", "/work/repo"), { bin: "/opt/tools/review", args: [] })
  assert.throws(() => commandOf("../other/r.sh", "/work/repo"), /outside the repository/)
  assert.throws(() => commandOf("a/../../r.sh", "/work/repo"), /outside the repository/)
  assert.throws(() => commandOf("  ", "/work/repo"), /empty/)
})

test("commandResult: the last JSON object on stdout is the answer; exit 75 means not usable now", () => {
  const good = commandResult('thinking...\n{"note":"not this"}\n{"verdict":"approve","level":0,"_usage":{"model":"gem-3","turns":4,"usd":0.02}}\n', { rc: 0 })
  assert.deepEqual(good, { ok: true, output: { verdict: "approve", level: 0 }, usage: { turns: 4, usd: 0.02, models: ["gem-3"] }, note: "answered" })
  // a pretty-printed answer, and the model from the config when the command names none
  assert.deepEqual(commandResult('{\n  "verdict": "reject"\n}\n', { rc: 0, model: "cfg-model" }).usage, { turns: 1, usd: 0, models: ["cfg-model"] })
  const away = commandResult("", { rc: TEMPFAIL, stderr: "warning\nnot logged in\n" })
  assert.deepEqual([away.ok, away.output, away.usage.unavailable], [false, null, "command"])
  assert.match(away.note, /not logged in/)
  assert.equal(commandResult("", { rc: 127, stderr: "could not start x: ENOENT" }).usage.unavailable, "not_started")
  // an answer with a failing exit code is not one; neither is no answer
  assert.deepEqual([commandResult('{"verdict":"approve"}', { rc: 3 }).output, commandResult("plain words", { rc: 0 }).output], [null, null])
  assert.match(commandResult("", { rc: 124 }).note, /time limit/)
})

test("a command reviewer runs like an agent: prompt on stdin, the schema's path as its last argument, no secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cmd-test-"))
  const bin = join(dir, "review.sh")
  writeFileSync(
    bin,
    `#!/bin/sh
cat > "$PWD/prompt.txt"
echo "$@" > "$PWD/args.txt"
cat "$2" > "$PWD/schema.txt"
env > "$PWD/env.txt"
echo "working"
echo '{"verdict":"approve","level":1,"summary":"fine","_usage":{"model":"gem-3"}}'
`,
  )
  chmodSync(bin, 0o755)
  const c = commandOf(`${bin} --fast`, dir)
  const res = await runAgent(
    commandAdapter("gem", c.args),
    { tag: "reviewer", prompt: "review this", cwd: dir, minutes: 1, schema: '{"type":"object"}', tools: "readonly" },
    { env: { PATH: process.env.PATH, HOME: dir, ANTHROPIC_API_KEY: "k1", OPENAI_API_KEY: "k2", PIPELINE_TOKEN: "t", GITHUB_TOKEN: "g", DEPLOY_KEY: "d" }, workDir: join(dir, "work"), bin: c.bin },
  )
  assert.deepEqual([res.ok, res.rc, res.output, res.usage], [true, 0, { verdict: "approve", level: 1, summary: "fine" }, { turns: 1, usd: 0, models: ["gem-3"] }])
  assert.equal(readFileSync(join(dir, "prompt.txt"), "utf8"), "review this")
  assert.match(readFileSync(join(dir, "args.txt"), "utf8"), /^--fast \S+reviewer\.schema\.json\n$/)
  assert.equal(readFileSync(join(dir, "schema.txt"), "utf8"), '{"type":"object"}')
  const env = readFileSync(join(dir, "env.txt"), "utf8")
  for (const secret of ["k1", "k2", "PIPELINE_TOKEN", "GITHUB_TOKEN", "DEPLOY_KEY"]) assert.ok(!env.includes(secret), secret)
  // a command that is not there: not usable, not a crash
  const gone = await runAgent(commandAdapter("gem"), { tag: "reviewer", prompt: "p", cwd: dir, minutes: 1, tools: "readonly" }, { env: { PATH: process.env.PATH }, workDir: join(dir, "work"), bin: join(dir, "nope") })
  assert.deepEqual([gone.ok, gone.usage.unavailable], [false, "not_started"])
})

test("machineProblem for a command: the public-repository rule holds, the file must be there, no version is asked", () => {
  const run = () => {
    throw new Error("a command is not asked for its version")
  }
  const hosted = { PIPELINE_RUNNER_ENVIRONMENT: "github-hosted" }
  assert.equal(machineProblem({ env: hosted, gh: {}, config: DEFAULTS, run, bin: "/x/r.sh", cli: "", exists: () => true }), "")
  assert.match(machineProblem({ env: hosted, gh: {}, config: DEFAULTS, run, bin: "/x/r.sh", cli: "", exists: () => false }), /reviewer's command "\/x\/r\.sh" is not on this machine/)
  assert.match(machineProblem({ env: { PIPELINE_RUNNER_ENVIRONMENT: "self-hosted", PIPELINE_REPO_PRIVATE: "false" }, gh: { repo: "o/r" }, config: DEFAULTS, run, bin: "/x/r.sh", cli: "", exists: () => true }), /public/)
})

test("prepareOutputs: the prepare job names the CLI to install and, for a reviewer with its own machine, where to run", async () => {
  const { prepareOutputs } = await import("../cli/main.mjs")
  const lines = (first) => Object.fromEntries(prepareOutputs(first, "abc", "e".repeat(40)).trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)))
  assert.deepEqual(lines({ go: true, order: { cli: "claude", link: { name: "claude", cli: "claude", runsOn: [] } } }), { go: "true", order_sha256: "abc", engine_sha: "e".repeat(40), agent_cli: "claude", agent_runs_on: "" })
  const gem = lines({ go: true, order: { cli: "", link: { name: "gem", command: "x", runsOn: ["self-hosted", "gem"] } } })
  assert.deepEqual([gem.agent_cli, gem.agent_runs_on], ["none", '["self-hosted","gem"]'])
  // a label that could break out of the line is not passed on at all
  assert.equal(lines({ go: true, order: { cli: "codex", link: { cli: "codex", runsOn: ["ok", "bad\nagent_cli=x"] } } }).agent_runs_on, "")
  assert.deepEqual(lines({ go: false, result: {} }), { go: "false", order_sha256: "abc", engine_sha: "e".repeat(40), agent_cli: "", agent_runs_on: "" })
})

test("the chain in the config template and in the install guide loads as written", () => {
  const template = readFileSync(new URL("../templates/pipeline.yml", import.meta.url), "utf8")
  const block = /# agents:\n#   reviewer:\n((?:#     .*\n|#       .*\n)+)/.exec(template)
  assert.ok(block, "the commented example is there")
  const c = loadConfig(`agents:\n  reviewer:\n${block[1].replace(/^# {2}/gm, "")}`)
  assert.deepEqual(reviewerChain(c).map((l) => [l.name, l.runsOn.length]), [["second-opinion", 2], ["claude", 0]])
  const guide = readFileSync(new URL("../docs/install.md", import.meta.url), "utf8")
  const yaml = /```yaml\n(agents:\n {2}executor: claude\n {2}reviewer:\n[\s\S]*?)```/.exec(guide)
  assert.ok(yaml, "the guide's example is there")
  assert.deepEqual(reviewerChain(loadConfig(yaml[1])).map((l) => l.name), ["second-opinion", "claude"])
})
