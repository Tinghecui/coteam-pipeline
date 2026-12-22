// Language packs (cli/locales/, cli/core/text.mjs): the shape of every pack, switching, and what
// the Chinese pack changes in the spec format, the prompts and what is written to people.
// Run: node --test test/locale.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { DEFAULTS, loadConfig } from "../cli/core/config.mjs"
import { parseItem, prReleaseItem } from "../cli/core/items.mjs"
import { buildAnswerPrompt, buildExecutorPrompt, buildReviewPrompt, languageNote, plainOf, prBody } from "../cli/core/prompts.mjs"
import { briefProblems, checkSpec, parseSpec, sectionOf } from "../cli/core/spec.mjs"
import * as text from "../cli/core/text.mjs"

const { EN, LOCALES, T, useLocale, locale, taskName } = text
const read = (name) => readFileSync(new URL(`../prompts/${name}`, import.meta.url), "utf8")
// Every test leaves the language as it found it: the other tests of this file expect English.
const inLocale = (name, fn) => {
  useLocale(name)
  try {
    return fn()
  } finally {
    useLocale("en")
  }
}
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof RegExp)
const kind = (v) => (Array.isArray(v) ? "list" : v instanceof RegExp ? "regexp" : typeof v)

// Entries a pack may leave to the English pack on purpose: text that goes to a model, and what
// GitHub only understands in English (closing keywords, a merge commit's title).
const INHERITED = ["T.pr.fixes", "T.pr.refs", "T.prompt.truncated", "T.prompt.languageNote", "T.errors", "ANSWERS_TEXT.prompt", "FIX_TEXT.mergeTitle", "FIX_TEXT.fb"]

test("every pack has the shape of the English one: no stray entry, the same kind of value, the same number of arguments", () => {
  for (const [name, pack] of Object.entries(LOCALES)) {
    if (name === "en") continue
    const missing = []
    const walk = (own, base, path) => {
      for (const k of Object.keys(own)) assert.ok(Object.hasOwn(base, k), `${name}: ${path}.${k} is not an entry of the English pack`)
      for (const [k, b] of Object.entries(base)) {
        const at = `${path}.${k}`
        if (!Object.hasOwn(own, k)) {
          if (!INHERITED.includes(at)) missing.push(at)
          continue
        }
        assert.equal(kind(own[k]), kind(b), `${name}: ${at}`)
        if (typeof b === "function") assert.equal(own[k].length, b.length, `${name}: ${at} takes other arguments`)
        if (isMap(b)) walk(own[k], b, at)
      }
    }
    for (const [k, v] of Object.entries(EN)) {
      if (typeof v === "function") assert.equal(typeof pack[k], "function", `${name}: ${k}`)
      else if (isMap(v)) walk(pack[k] || {}, v, k)
    }
    assert.deepEqual(missing, [], `${name}: entries left untranslated`)
  }
})

test("useLocale rewrites the objects in place, so a reference kept by a module follows; an unknown language is refused", () => {
  const pr = T.pr
  const headings = T.spec.headings
  assert.equal(locale(), "en")
  assert.equal(pr.what, "What this PR does")
  inLocale("zh", () => {
    assert.equal(locale(), "zh")
    assert.equal(text.T, T)
    assert.equal(T.pr, pr)
    assert.equal(pr.what, "这个 PR 做了什么")
    assert.equal(headings.split, "PR 拆分")
    assert.equal(taskName(5, 2), "#5 第 2 行")
    // left to the English pack: GitHub's closing keywords, and what a model reads
    assert.equal(pr.fixes(7), "Fixes #7")
    assert.equal(pr.refs(7), "Refs #7")
    assert.match(text.FIX_TEXT.fb.people, /^## Decisions by people$/)
  })
  assert.equal(pr.what, "What this PR does")
  assert.equal(headings.split, "PR split")
  assert.equal(taskName(5, 2), "#5 row 2")
  assert.deepEqual(T, EN.T)
  assert.throws(() => useLocale("xx"), /unknown language "xx" \(known: en, zh\)/)
  assert.equal(locale(), "en")
})

test("config: language defaults to en, takes a pack's name, and loading a config switches to it", () => {
  assert.equal(DEFAULTS.language, "en")
  try {
    assert.equal(loadConfig("version: 1\nlanguage: zh\n").language, "zh")
    assert.equal(locale(), "zh")
    assert.equal(loadConfig("version: 1\n").language, "en")
    assert.equal(locale(), "en")
    assert.throws(() => loadConfig("version: 1\nlanguage: fr\n"), /language: must be one of: en, zh/)
    // a config that does not load changes nothing
    loadConfig("version: 1\nlanguage: zh\n")
    assert.throws(() => loadConfig("version: 1\nlanguage: en\nmode: sometimes\n"), /mode/)
    assert.equal(locale(), "zh")
  } finally {
    useLocale("en")
  }
})

const zhBrief = [
  "**一句话**：设置里多一个开关；关着的时候，别的设备看不到你的草稿。",
  "**前情提要**：现在草稿会出现在每一台设备上。",
  "**为什么要改**：有人在公司电脑上写了半条消息，家里人在手机上看到了。",
  "**有哪些做法**",
  "",
  "| | 做法 | 好处 | 坏处 |",
  "| --- | --- | --- | --- |",
  "| **A（选了这个）** | 加一个开关，默认关 | 不想要的人不受影响 | 多一个设置 |",
  "| B | 草稿一律不同步 | 简单 | 想要的人没得选 |",
  "",
  "**谁定的**：负责人，11 月 16 日的讨论里。",
  "**出错会怎样、怎么退**：最坏草稿不同步了；撤回这几个 PR 就回到今天的样子。",
  "**怎么验**：两台设备登录，在一台上写草稿；开关打开之前另一台看不到。",
].join("\n")
const zhSpec = ({ open = "无", deps = "1、2", brief = zhBrief } = {}) =>
  `## 给人看的\n\n${brief}\n\n## 需求\n\n一个开关。\n\n## 完成标准\n\n1. 字段存下来了。\n2. 桌面端读得到。\n\n## 已定的决定\n\n1. 默认关。\n\n## 待定\n\n${open}\n\n## 不做什么\n\n1. 不做手机端。\n\n## 现状\n\n1. 没有这个字段。\n\n## PR 拆分\n\n| # | 做什么 | 主要改哪里 | 要先做完 | 怎么验证 |\n| --- | --- | --- | --- | --- |\n| 1 | 后端存字段 | \`server/account.js\` | 无 | 完成标准 1 |\n| 2 | 桌面端读字段 | \`desktop/sync.js\` | 1 | 完成标准 2 |\n| 3 | 设置界面 | \`app/settings.jsx\` | ${deps} | 界面上有开关 |\n\n## 风险和注意\n\n无\n`

test("zh: a spec issue in the Chinese format reads; the English format still reads; under en the Chinese one is not a spec", () => {
  inLocale("zh", () => {
    const spec = parseSpec(zhSpec())
    assert.deepEqual(spec.problems, [])
    assert.equal(spec.isSpec, true)
    assert.deepEqual(spec.rows.map((r) => [r.n, r.deps]), [[1, []], [2, [1]], [3, [1, 2]]])
    assert.equal(spec.rows[0].where, "`server/account.js`")
    assert.equal(spec.rows[2].verify, "界面上有开关")
    assert.match(spec.summary, /^\*\*一句话\*\*/)
    assert.match(spec.criteria, /字段存下来了/)
    assert.equal(sectionOf(spec.sections, "outOfScope"), "1. 不做手机端。")
    assert.deepEqual(checkSpec(zhSpec()), [])
    assert.deepEqual(briefProblems(zhBrief), [])

    // what it refuses, said the pack's way
    assert.deepEqual(parseSpec(zhSpec({ open: "默认开还是关？" })).problems, ["「## 待定」还没清空：默认开还是关？。先定下来，把结论挪到「## 已定的决定」，这里写「无」。"])
    assert.deepEqual(parseSpec(zhSpec({ deps: "1到2" })).problems, ["第 3 行的「要先做完」写了范围「1到2」：要一个个列出来（1、2、3），范围读不懂。"])
    assert.deepEqual(parseSpec(zhSpec({ deps: "等后端" })).problems, ["第 3 行的「要先做完」只能写行号（1、2）和 issue / PR 号（#123），或者「无」。现在是「等后端」。"])
    assert.deepEqual(parseSpec(zhSpec({ deps: "1 和 #40" })).rows[2].deps, [1, { pr: 40 }])
    assert.deepEqual(briefProblems(zhBrief.replace("（选了这个）", "")), ["「给人看的」里那张做法的表要标出选了哪个（那一行写「选了这个」）。"])
    assert.deepEqual(briefProblems("**问题**：存不上。\n**原因**：按钮没接上。\n**改法**：接上。\n**风险和怎么验**：低；点一下保存。"), [])
    assert.match(checkSpec(zhSpec().replace("## 现状\n\n1. 没有这个字段。\n\n", ""))[0], /^「## 现状」没有或者是空的/)

    // an issue in the English format, and a brief with the English labels
    const body = "## Summary\n\n**Problem**: x.\n**Cause**: y.\n**Fix**: z.\n**Risk and how to verify**: low.\n\n## Requirement\n\nr\n\n## Acceptance criteria\n\n1. c\n\n## Decisions\n\nnone\n\n## Open questions\n\nnone\n\n## Out of scope\n\nnone\n\n## Current state\n\ns\n\n## PR split\n\n| # | What | Where | Depends on | How to verify |\n| --- | --- | --- | --- | --- |\n| 1 | a | `x` | none | c |\n| 2 | b | `y` | 1 and #7 | c |\n"
    const en = parseSpec(body)
    assert.deepEqual([en.isSpec, en.problems, en.rows.map((r) => r.deps)], [true, [], [[], [1, { pr: 7 }]]])
    assert.deepEqual(checkSpec(body), [])
  })
  const spec = parseSpec(zhSpec())
  assert.equal(spec.isSpec, false)
  assert.equal(spec.summary, "")
})

test("zh: the models are told to write Chinese and how this repository names the sections; en prompts say nothing about language", () => {
  const config = { base: "main", stack: { setup: [], test: "make test", check: [] }, risk: { forbidden: [".github/**"] }, branch_prefix: "pipeline/", labels: { work: "pipeline" } }
  const issue = { number: 3, title: "存不上", body: "点保存没反应。" }
  const exec = (o = {}) => buildExecutorPrompt({ template: read("executor.md"), config, issue, comments: [], branch: "pipeline/3-x", base: "0123456789ab", nonce: "n", today: "2026-12-09", ...o })
  const review = (o = {}) => buildReviewPrompt({ template: read("reviewer.md"), config, pr: { number: 60, title: "接上保存", body: "Fixes #3", labels: [] }, issue, diffStat: " a | 1 +", nonce: "n", ...o })
  const answer = () => buildAnswerPrompt({ template: read("answerer.md"), item: { number: 8, body: "问", options: [{ key: "A", what: "合", action: "merge" }] }, does: { merge: "merges it" }, answer: { by: "o", body: "合吧" }, nonce: "n" })
  assert.equal(languageNote(), "")
  for (const p of [exec(), review(), answer()]) assert.doesNotMatch(p, /Language:|Chinese/)
  inLocale("zh", () => {
    const note = languageNote()
    assert.match(note, /^Language: the people who read your output read Simplified Chinese/)
    assert.match(note, /"PR split" = "PR 拆分"/)
    assert.match(note, /"Acceptance criteria" = "完成标准"/)
    assert.match(note, /"Decided by the executor" = "执行员自己定的"/)
    // "Summary" is both a section of the issue and the title in a PR: named once
    assert.equal(note.split('"Summary" =').length, 2)
    assert.ok(exec().includes(`# Output (must match the JSON schema)\n\n- ${note}\n- \`summary\``))
    assert.ok(review().includes(`# Output (must match the JSON schema)\n\n- ${note}\n- \`verdict\``))
    assert.ok(answer().includes(`\n${note}\n\nReply with the JSON object`))
    // the reviewer gets the Chinese sections of the spec
    const spec = parseSpec(zhSpec())
    const p = review({ issue: { number: 9, title: "开关", body: zhSpec() }, spec, row: spec.rows[1] })
    assert.match(p, /## Acceptance criteria\n\n1\. 字段存下来了。/)
    assert.match(p, /## Decisions\n\n1\. 默认关。/)
    assert.match(p, /## Out of scope\n\n1\. 不做手机端。/)
    // the comments, in both prompts, are set apart and marked the same way in every language
    const comments = [{ body: "标题为空时才这样。", user: { login: "sam" } }, { body: "手机端先不动。", user: { login: "ann" }, standing: "owner" }]
    const text = "COMMENT-n by @sam\n标题为空时才这样。\n\nCOMMENT-n by @ann (owner)\n手机端先不动。\n"
    assert.ok(review({ comments }).includes(`<<<COMMENTS-n\n${text}COMMENTS-n>>>\n`))
    assert.ok(exec({ comments }).endsWith(`${text}ISSUE-n>>>\n`))
  })
})

test("zh: the pull request description and a decision item are written in Chinese; a description written in English is still read", () => {
  const out = { summary: "接上保存按钮", plain: { what: "点保存会存下来了。", decided_myself: [], risk: "撤回这个 PR。", verify: "点保存，刷新，还在。" }, files: [{ path: "a.js", why: "接线" }], evidence: { red: { command: "t", output: "fail" }, green: { command: "t", output: "ok" }, checks: [] }, not_verified: [] }
  const english = prBody(out, { issue: 3, files: ["a.js"], model: "m", turns: 4, usd: 0.5 })
  inLocale("zh", () => {
    const body = prBody(out, { issue: 3, files: ["a.js"], model: "m", turns: 4, usd: 0.5 })
    assert.match(body, /^Fixes #3\n\n## 给人看的\n\n\*\*这个 PR 做了什么\*\*：?/)
    assert.match(body, /\*\*执行员自己定的\*\*：没有，完全照 issue 写的做。/)
    assert.match(body, /> 由管线的执行员写的（m，4 轮，约 \$0\.50）。/)
    assert.match(body, /## 证据（先红后绿）/)
    assert.match(plainOf(body), /^\*\*这个 PR 做了什么\*\*/)
    assert.match(plainOf(english), /^\*\*What this PR does\*\*/)

    const item = prReleaseItem({ pr: { number: 60, title: "接上保存", head: { sha: "a".repeat(40) } }, cause: "level3", owners: ["o"] })
    assert.match(item.title, /^\[等你定\] PR #60 在等负责人/)
    assert.match(item.body, /\*\*要你定一下。\*\* 负责人不回答就什么都不会发生/)
    assert.match(item.body, /\| \| 选项 \| 管线会怎么做 \| 好处 \| 坏处 \|/)
    assert.match(item.body, /只有 @o 的回答算数/)
    assert.doesNotMatch(item.body.replace(/<!--[\s\S]*?-->/g, ""), /\b(the|Needs|Options|answer)\b/)
    // the item is found again by its mark, whatever the language of its text
    assert.equal(parseItem({ number: 8, state: "open", title: item.title, body: item.body }).pr, 60)
  })
  assert.match(plainOf(english), /^\*\*What this PR does\*\*/)
})
