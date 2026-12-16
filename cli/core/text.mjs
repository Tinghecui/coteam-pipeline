// The wording of every module, in the language of `language` in the config (cli/locales/).
// Modules import the objects below once and keep them: useLocale() rewrites their contents in
// place, so a reference taken at import time (`const P = T.pr`) follows the language too. Take a
// string or a function out of them when it is needed, not when the module loads.
// An entry a pack leaves out comes from the English pack, which is the base of every other.
import * as en from "../locales/en.mjs"
import * as zh from "../locales/zh.mjs"

export const LOCALES = { en, zh }
// The English pack as it is, whatever language is in use: what is always understood in a spec
// issue besides the language's own format (cli/core/spec.mjs).
export const EN = en

const NAMES = ["T", "LEDGER_TEXT", "DECIDE_TEXT", "ITEMS_TEXT", "REVIEW_TEXT", "PLAN_TEXT", "ANSWERS_TEXT", "ASK_TEXT", "BOARD_TEXT", "TICK_TEXT", "FIX_TEXT"]
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof RegExp)

function fill(target, base, over) {
  for (const k of Object.keys(target)) if (!Object.hasOwn(base, k)) delete target[k]
  for (const [k, b] of Object.entries(base)) {
    const o = over && Object.hasOwn(over, k) ? over[k] : undefined
    if (isMap(b)) {
      if (!isMap(target[k])) target[k] = {}
      fill(target[k], b, isMap(o) ? o : undefined)
    } else target[k] = o !== undefined && typeof o === typeof b ? o : b
  }
}

const live = Object.fromEntries(NAMES.map((n) => [n, {}]))
let current = "en"

// Switch every text to the pack `name`. loadConfig() calls it with the config's `language`.
export function useLocale(name = "en") {
  const pack = LOCALES[name]
  if (!pack) throw new Error(`unknown language "${name}" (known: ${Object.keys(LOCALES).join(", ")})`)
  for (const n of NAMES) fill(live[n], en[n], pack[n])
  current = name
  return name
}
export const locale = () => current
useLocale("en")

export const { T, LEDGER_TEXT, DECIDE_TEXT, ITEMS_TEXT, REVIEW_TEXT, PLAN_TEXT, ANSWERS_TEXT, ASK_TEXT, BOARD_TEXT, TICK_TEXT, FIX_TEXT } = live
// "#5", "#5 row 2": how an issue or one row of a spec issue is named in a sentence.
export const taskName = (issue, row) => (LOCALES[current].taskName || en.taskName)(issue, row)
