// First-line rewrite pipeline: chat, responses, Anthropic shapes + option parsing.

import test from "node:test"
import assert from "node:assert/strict"

import {
  FALLBACK_FIRST_LINE,
  firstLineOf,
  withFirstLineInBody,
  firstLineInBody,
  firstLineOption,
} from "../../src/pipeline/first-line.mjs"
import { FIRST_LINE_OPTION_KEY, PROVIDER } from "../../src/marvis/catalog.mjs"

const CUSTOM = "You are an assistant that answers in Chinese."

test("FALLBACK_FIRST_LINE has no agent product names", () => {
  assert.equal(FALLBACK_FIRST_LINE, "You are Marvis, Tencent's AI assistant.")
  assert.doesNotMatch(FALLBACK_FIRST_LINE, /Claude|Codex|GPT|DeepSeek|Harness|Cursor/i)
})

test("firstLineOf returns the text before the first newline", () => {
  assert.equal(firstLineOf("one line"), "one line")
  assert.equal(firstLineOf("first\nsecond\nthird"), "first")
  assert.equal(firstLineOf("first\r\nsecond"), "first\r")
  assert.equal(firstLineOf(""), "")
})

test("chat messages: first string system message first line replaced, later lines and other messages kept", () => {
  const body = {
    model: "x",
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: "You are Claude Code.\nSecond line stays." },
      { role: "system", content: "Later system stays." },
      { role: "user", content: [{ type: "text", text: "later" }] },
    ],
  }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.notEqual(out, body)
  assert.equal(body.messages[1].content, "You are Claude Code.\nSecond line stays.", "input not mutated")
  assert.equal(out.messages[1].content, `${CUSTOM}\nSecond line stays.`)
  assert.equal(out.messages[0], body.messages[0])
  assert.equal(out.messages[2], body.messages[2], "only the first string system message is touched")
  assert.equal(out.messages[3], body.messages[3])
  assert.equal(out.model, "x")
})

test("chat messages: non-string system content is skipped until a string system message", () => {
  const body = {
    messages: [
      { role: "system", content: [{ type: "text", text: "blocks" }] },
      { role: "system", content: "Target\nkeep" },
    ],
  }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.equal(out.messages[0], body.messages[0])
  assert.equal(out.messages[1].content, `${CUSTOM}\nkeep`)
})

test("responses instructions: first line replaced, following lines preserved", () => {
  const body = { instructions: "You are Codex.\nSecond line stays.", input: "ping" }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.notEqual(out, body)
  assert.equal(out.instructions, `${CUSTOM}\nSecond line stays.`)
  assert.equal(out.input, "ping")
  assert.equal(body.instructions, "You are Codex.\nSecond line stays.")
})

test("anthropic top-level system string: first line replaced, later lines preserved", () => {
  const body = { system: "You are Claude Code.\nSecond line stays.", messages: [] }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.notEqual(out, body)
  assert.equal(out.system, `${CUSTOM}\nSecond line stays.`)
})

test("anthropic system blocks: only the first text block first line is replaced; other fields kept", () => {
  const body = {
    system: [
      { type: "text", text: "You are Claude Code.\nSecond line stays.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "A second block stays put." },
    ],
  }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.notEqual(out, body)
  assert.equal(out.system[0].text, `${CUSTOM}\nSecond line stays.`)
  assert.deepEqual(out.system[0].cache_control, { type: "ephemeral" })
  assert.equal(out.system[1], body.system[1])
  assert.equal(out.system[1].text, "A second block stays put.")
})

test("anthropic system blocks: non-text leading blocks are skipped", () => {
  const body = {
    system: [
      { type: "image", source: {} },
      { type: "text", text: "Target block\nline two" },
      { type: "text", text: "Later block" },
    ],
  }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.equal(out.system[0], body.system[0])
  assert.equal(out.system[1].text, `${CUSTOM}\nline two`)
  assert.equal(out.system[2], body.system[2])
})

test("multiple shapes in one body all get their first line rewritten", () => {
  const body = {
    messages: [{ role: "system", content: "A\nnext" }],
    instructions: "B\nnext",
    system: "C\nnext",
  }
  const out = withFirstLineInBody(body, CUSTOM)
  assert.equal(out.messages[0].content, `${CUSTOM}\nnext`)
  assert.equal(out.instructions, `${CUSTOM}\nnext`)
  assert.equal(out.system, `${CUSTOM}\nnext`)
})

test("no-op cases return the exact same object reference", () => {
  const cases = [
    {},
    { messages: [{ role: "user", content: "hi" }] },
    { instructions: "   " },
    { system: "" },
    { system: [] },
    { system: [{ type: "image", source: {} }] },
    null,
    undefined,
    "string",
    42,
  ]
  for (const body of cases) {
    assert.equal(withFirstLineInBody(body, CUSTOM), body, JSON.stringify(body))
  }
  const noSystem = { messages: [{ role: "user", content: "x" }] }
  assert.equal(withFirstLineInBody(noSystem, CUSTOM), noSystem)
})

test("firstLineInBody reads the effective first line with messages > instructions > system priority", () => {
  assert.equal(firstLineInBody({ messages: [{ role: "system", content: "  First line  \nsecond" }] }), "First line")
  assert.equal(firstLineInBody({ instructions: "Instr\nsecond" }), "Instr")
  assert.equal(firstLineInBody({ system: "Sys\nsecond" }), "Sys")
  assert.equal(
    firstLineInBody({
      system: [
        { type: "image", source: {} },
        { type: "text", text: "  Block line  \nrest" },
      ],
    }),
    "Block line",
  )
  assert.equal(
    firstLineInBody({
      messages: [{ role: "system", content: "Msg" }],
      instructions: "Instr",
      system: "Sys",
    }),
    "Msg",
  )
  assert.equal(firstLineInBody({ messages: [{ role: "system", content: "  " }], instructions: "Instr" }), "Instr")
  assert.equal(firstLineInBody({ messages: [{ role: "user", content: "u" }], system: "Sys" }), "Sys")
  for (const bad of [null, undefined, {}, { system: [] }, { system: [{ type: "text", text: "  " }] }]) {
    assert.equal(firstLineInBody(bad), "")
  }
})

/** Build input.magpie.option from a switch map; records requested keys. */
function optionInput(switches = {}, { throws = false } = {}) {
  const asked = []
  return {
    asked,
    input: {
      magpie: {
        option(provider, key) {
          asked.push([provider, key])
          if (throws) throw new Error("option store broken")
          return switches[key]
        },
      },
    },
  }
}

test("firstLineOption: defaults to mode blocked with built-in fallback text", () => {
  const { input, asked } = optionInput()
  assert.deepEqual(firstLineOption(input, {}), { mode: "blocked", text: FALLBACK_FIRST_LINE })
  assert.deepEqual(asked, [
    [PROVIDER, "first_line_always"],
    [PROVIDER, "first_line_fallback"],
  ])
  assert.deepEqual(firstLineOption(undefined, undefined), { mode: "blocked", text: FALLBACK_FIRST_LINE })
})

test("firstLineOption: switch matrix maps to mode", () => {
  const cases = [
    [{}, "blocked"],
    [{ first_line_fallback: true }, "blocked"],
    [{ first_line_fallback: false }, "off"],
    [{ first_line_always: true }, "always"],
    [{ first_line_always: true, first_line_fallback: false }, "always"],
    [{ first_line_always: false, first_line_fallback: false }, "off"],
    [{ first_line_always: "yes", first_line_fallback: 0 }, "blocked"],
    [{ first_line_always: null, first_line_fallback: undefined }, "blocked"],
  ]
  for (const [switches, mode] of cases) {
    const { input } = optionInput(switches)
    assert.equal(firstLineOption(input, {}).mode, mode, JSON.stringify(switches))
  }
})

test("firstLineOption: option() failures fall back to defaults", () => {
  const { input } = optionInput({ first_line_always: true }, { throws: true })
  assert.equal(firstLineOption(input, {}).mode, "blocked")
})

test("firstLineOption: all supported option text shapes are read and trimmed", () => {
  const cases = [
    { "提示词首行替换": "  Custom line  " },
    { text: "  Custom line  " },
    { firstLine: { text: "  Custom line  " } },
    JSON.stringify({ 提示词首行替换: "  Custom line  " }),
    JSON.stringify({ firstLine: { text: "  Custom line  " } }),
    { firstLine: { mode: "always", text: "  Custom line  " } },
  ]
  for (const options of cases) {
    assert.equal(firstLineOption({}, options).text, "Custom line", JSON.stringify(options))
  }
  assert.equal(firstLineOption({}, { firstLine: { text: "Line one\n  line two" } }).text, "Line one line two")
})

test("firstLineOption: blank or malformed options fall back safely to the built-in sentence", () => {
  const cases = [
    undefined,
    null,
    {},
    { firstLine: {} },
    { firstLine: { text: "   " } },
    { firstLine: { text: 42 } },
    { firstLine: "oops" },
    { text: "  " },
    { "提示词首行替换": "   " },
    { "提示词首行替换": 123 },
    "{not json",
    "null",
    JSON.stringify({ unrelated: true }),
  ]
  for (const options of cases) {
    assert.equal(firstLineOption({}, options).text, FALLBACK_FIRST_LINE, JSON.stringify(options))
  }
})
