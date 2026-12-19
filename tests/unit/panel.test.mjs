// Panel and option example consistency with the runtime fallback first line.

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { FALLBACK_FIRST_LINE } from "../../src/pipeline/first-line.mjs"

test("panel script and package option example display the real fallback first line", () => {
  const panel = readFileSync(new URL("../../panel/first-line.js", import.meta.url), "utf8")
  const html = readFileSync(new URL("../../panel/first-line.html", import.meta.url), "utf8")
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  const example = JSON.stringify(pkg.optionsExample)
  assert.ok(panel.includes(JSON.stringify(FALLBACK_FIRST_LINE)), "panel FALLBACK must match runtime")
  assert.ok(panel.includes(FALLBACK_FIRST_LINE), "panel text must mention the runtime fallback")
  assert.ok(example.includes(FALLBACK_FIRST_LINE), "package optionsExample must mention the runtime fallback")
  assert.ok(!panel.includes("You are a helpful assistant."), "stale generic fallback must not remain")
  assert.equal("firstLine" in pkg.optionsExample, false, "optionsExample must not document ignored mode fields")
  assert.ok(html.includes('id="reset"'), "panel dialog offers reset-to-default action")
  assert.ok(html.includes('id="text"') && html.includes('id="dlg-status"'))
  assert.equal((html.match(/id="saved"/g) ?? []).length, 1, "status ids must stay unique")
  assert.ok(html.includes("_magpie/bridge.js"), "panel loads magpie bridge")
  assert.equal(/\bfetch\s*\(/.test(panel), false, "panel must not use network fetch")
})
