// Catalog contract: model table, aliases, static/provider shapes, plugin options.

import test from "node:test"
import assert from "node:assert/strict"

import {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  BASE_V1,
  SDK,
  BUSINESS_ID,
  QQ_APP_ID,
  WX_APP_ID,
  REFRESH_PATH,
  LOGIN_TYPE,
  CLIENT,
  BROWSER_UA,
  REFRESH_LEAD_MS,
  DEFAULT_OUTPUT_TOKENS,
  ICON,
  MODELS,
  DEFAULT_MODEL,
  DISPLAY_BY_SLOT,
  SLOT_BY_DISPLAY,
  OURS_DISPLAY_SUFFIXES,
  MODEL_ALIASES,
  UNAVAILABLE_MODEL_IDS,
  FAKE_SERVED_MODEL_LABELS,
  isFakeServedModelLabel,
  canonicalModelId,
  displayModelId,
  expectedServedModel,
  isUnavailableModel,
  staticModels,
  providerModels,
  FIRST_LINE_OPTION_KEY,
  PLUGIN_OPTIONS,
} from "../../src/marvis/catalog.mjs"

const IDS = [
  "deepseek-v4.1-flash-1214",
  "hy4-flash",
  "qwen3.8-27b",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4-flash-0731",
  "hy4",
  "main-auto",
  "hunyuan-2.0-instruct-20251111",
  "venus-vision-llm",
]
const SLOTS = [
  "deepseek-v4-flash-official",
  "hy3-preview-agent-real",
  "hunyuan-turbos-vision",
  "deepseek-v4.1-flash-official",
  "deepseek-v4-flash-volcengine",
  "hy4",
  "main-auto",
  "hunyuan-2.0-instruct-20251111",
  "venus-vision-llm",
]

test("provider identity and base endpoints", () => {
  assert.equal(PROVIDER, "marvis")
  assert.equal(PROVIDER_NAME, "腾讯 Marvis TENCENT")
  assert.equal(BASE, "https://yybadaccess.3g.qq.com")
  assert.equal(BASE_V1, "https://yybadaccess.3g.qq.com/v1")
  assert.equal(SDK, "@ai-sdk/openai-compatible")
  assert.equal(BUSINESS_ID, "marvis_client")
  assert.equal(QQ_APP_ID, "1903794758")
  assert.equal(WX_APP_ID, "wxb650708317d56f88")
  assert.equal(REFRESH_PATH, "/marvis_client_login/marvis_refresh_token")
  assert.deepEqual(LOGIN_TYPE, { QC: "1", WX: "2" })
  assert.equal(CLIENT, "AsyncOpenAI/Python 2.32.0")
  assert.match(BROWSER_UA, /Marvis\/1\.60\.3800\.108/)
  assert.equal(REFRESH_LEAD_MS, 5 * 60_000)
  assert.equal(DEFAULT_OUTPUT_TOKENS, 32_000)
  assert.ok(ICON.startsWith("data:image/png;base64,"))
})

test("exact 9 model entries in order with expected ids, slots, labels, contexts and capabilities", () => {
  assert.equal(MODELS.length, 9)
  assert.deepEqual(MODELS.map((m) => m.id), IDS)
  assert.deepEqual(MODELS.map((m) => m.slot), SLOTS)
  assert.deepEqual(MODELS.map((m) => m.label), [
    "DeepSeek V4.1 Flash 1214",
    "HY4-Flash",
    "Qwen 3.8 27B",
    "DeepSeek V4.1 Flash 1017",
    "DeepSeek V4 Flash 0731",
    "hy4",
    "main-auto",
    "hunyuan-2.0-instruct-20251111",
    "venus-vision-llm",
  ])
  assert.deepEqual(MODELS.map((m) => m.context), [1_000_000, 1_000_000, 32_000, 1_000_000, 1_000_000, 1_000_000, 200_000, 200_000, 200_000])
  assert.deepEqual(MODELS[0].capabilities, {
    reasoning: true,
    tools: true,
    vision: true,
    efforts: ["low", "high", "max"],
  })
  assert.deepEqual(MODELS[1].capabilities, { reasoning: true, tools: true })
  assert.deepEqual(MODELS[2].capabilities, { vision: true })
  assert.deepEqual(MODELS[3].capabilities, MODELS[0].capabilities)
  assert.deepEqual(MODELS[4].capabilities, { reasoning: true, tools: true })
  assert.deepEqual(MODELS[5].capabilities, { reasoning: true, tools: true, vision: true })
  assert.deepEqual(MODELS[7].capabilities, { reasoning: true })
  assert.deepEqual(MODELS[8].capabilities, { reasoning: true, vision: true })
  assert.equal(DEFAULT_MODEL, "deepseek-v4-flash-official")
})

test("display maps cover exactly the 9 models both ways", () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 9)
  assert.equal(Object.keys(SLOT_BY_DISPLAY).length, 9)
  assert.deepEqual(Object.keys(DISPLAY_BY_SLOT), SLOTS)
  assert.deepEqual(Object.keys(SLOT_BY_DISPLAY), IDS)
  for (const model of MODELS) {
    assert.equal(DISPLAY_BY_SLOT[model.slot], model.id)
    assert.equal(SLOT_BY_DISPLAY[model.id], model.slot)
  }
  assert.equal(Object.isFrozen(DISPLAY_BY_SLOT), true)
  assert.equal(Object.isFrozen(SLOT_BY_DISPLAY), true)
})

test("staticModels() has the config quick shape for all 5 ids", () => {
  const models = staticModels()
  assert.deepEqual(Object.keys(models), IDS)
  for (const id of IDS) {
    const m = models[id]
    assert.equal(m.id, id)
    assert.equal(typeof m.name, "string")
    assert.ok(m.name.length > 0)
    assert.equal(typeof m.attachment, "boolean")
    assert.ok(Array.isArray(m.modalities.input))
    assert.ok(m.modalities.input.includes("text"))
    assert.deepEqual(m.modalities.output, ["text"])
    assert.equal(typeof m.tool_call, "boolean")
    assert.equal(typeof m.reasoning, "boolean")
    assert.equal(m.toolcall, undefined, "config shape uses tool_call, not toolcall")
    assert.equal(typeof m.limit.context, "number")
    assert.equal(m.limit.output, ["deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017"].includes(id) ? 128_000 : DEFAULT_OUTPUT_TOKENS)
  }
  assert.equal(models["deepseek-v4.1-flash-1214"].apiId, "deepseek-v4-flash-official")
  assert.equal(models["deepseek-v4.1-flash-1214"].attachment, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].tool_call, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].reasoning, true)
  assert.equal(models["hy4-flash"].attachment, false)
  assert.deepEqual(models["hy4-flash"].modalities.input, ["text"])
  assert.equal(models["hy4-flash"].tool_call, true)
  assert.equal(models["qwen3.8-27b"].attachment, true)
  assert.deepEqual(models["qwen3.8-27b"].modalities.input, ["text", "image"])
  assert.equal(models["qwen3.8-27b"].tool_call, false)
  assert.equal(models["qwen3.8-27b"].reasoning, false)
  assert.equal(models["qwen3.8-27b"].apiId, "hunyuan-turbos-vision")
  assert.equal(models["deepseek-v4.1-flash-1017"].apiId, "deepseek-v4.1-flash-official")
  assert.equal(models["deepseek-v4-flash-0731"].apiId, "deepseek-v4-flash-volcengine")
})

test("variants: the two DeepSeek V4.1 entries declare low/high/max reasoning efforts", () => {
  const statics = staticModels()
  for (const id of ["deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017"]) {
    assert.deepEqual(Object.keys(statics[id].variants).sort(), ["high", "low", "max"])
    for (const effort of ["low", "high", "max"]) {
      assert.equal(statics[id].variants[effort].reasoningEffort, effort)
    }
  }
  assert.equal(statics["deepseek-v4-flash-0731"].variants, undefined)
  assert.equal(statics["hy4-flash"].variants, undefined)
  assert.equal(statics["qwen3.8-27b"].variants, undefined)
})

test("providerModels() has the OpenCode shape with five explicit input modalities", () => {
  const models = providerModels()
  assert.deepEqual(Object.keys(models), IDS)
  for (const id of IDS) {
    const m = models[id]
    assert.equal(m.id, id)
    assert.equal(typeof m.name, "string")
    assert.ok(m.name.length > 0)
    assert.equal(m.status, "active")
    assert.equal(typeof m.api.id, "string")
    assert.equal(m.api.url, BASE_V1)
    assert.equal(m.api.npm, SDK)
    assert.equal(typeof m.capabilities.reasoning, "boolean")
    assert.equal(typeof m.capabilities.attachment, "boolean")
    assert.equal(typeof m.capabilities.toolcall, "boolean")
    assert.equal(m.tool_call, undefined, "provider shape uses capabilities.toolcall")
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.input[key], "boolean", `${id}.capabilities.input.${key}`)
    }
    assert.equal(m.capabilities.input.text, true)
    assert.equal(m.capabilities.input.audio, false)
    assert.equal(m.capabilities.input.video, false)
    assert.equal(m.capabilities.input.pdf, false)
    assert.deepEqual(m.capabilities.output, { text: true })
    assert.equal(typeof m.limit.context, "number")
    assert.equal(m.limit.output, ["deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017"].includes(id) ? 128_000 : DEFAULT_OUTPUT_TOKENS)
  }
  assert.equal(models["deepseek-v4.1-flash-1214"].api.id, "deepseek-v4-flash-official")
  assert.equal(models["deepseek-v4.1-flash-1214"].capabilities.attachment, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].capabilities.toolcall, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].capabilities.reasoning, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].capabilities.input.image, true)
  assert.deepEqual(Object.keys(models["deepseek-v4.1-flash-1214"].variants).sort(), ["high", "low", "max"])
  assert.equal(models["hy4-flash"].api.id, "hy3-preview-agent-real")
  assert.equal(models["hy4-flash"].capabilities.input.image, false)
  assert.equal(models["hy4-flash"].variants, undefined)
  assert.equal(models["qwen3.8-27b"].api.id, "hunyuan-turbos-vision")
  assert.equal(models["qwen3.8-27b"].capabilities.attachment, true)
  assert.equal(models["qwen3.8-27b"].capabilities.input.image, true)
  assert.equal(models["qwen3.8-27b"].variants, undefined)
  assert.equal(models["deepseek-v4.1-flash-1017"].api.id, "deepseek-v4.1-flash-official")
  assert.equal(models["deepseek-v4-flash-0731"].api.id, "deepseek-v4-flash-volcengine")
})

test("MODEL_ALIASES: legacy numeric ids 0..8 map to slots in catalog order", () => {
  assert.deepEqual(MODEL_ALIASES, {
    0: "deepseek-v4-flash-official",
    1: "hy3-preview-agent-real",
    2: "hunyuan-turbos-vision",
    3: "deepseek-v4.1-flash-official",
    4: "deepseek-v4-flash-volcengine",
    5: "hy4",
    6: "main-auto",
    7: "hunyuan-2.0-instruct-20251111",
    8: "venus-vision-llm",
  })
  assert.equal(Object.keys(MODEL_ALIASES).length, 9)
})

test("canonicalModelId resolves numeric aliases, display ids, slots, legacy names and passthrough", () => {
  assert.equal(canonicalModelId("0"), "deepseek-v4-flash-official")
  assert.equal(canonicalModelId("1"), "hy3-preview-agent-real")
  assert.equal(canonicalModelId("2"), "hunyuan-turbos-vision")
  assert.equal(canonicalModelId("3"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("4"), "deepseek-v4-flash-volcengine")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-1214"), "deepseek-v4-flash-official")
  assert.equal(canonicalModelId("hy4-flash"), "hy3-preview-agent-real")
  assert.equal(canonicalModelId("qwen3.8-27b"), "hunyuan-turbos-vision")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-1017"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("deepseek-v4-flash-0731"), "deepseek-v4-flash-volcengine")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("hy3-preview-agent-real"), "hy3-preview-agent-real")
  assert.equal(canonicalModelId("hunyuan-turbos-vision"), "hunyuan-turbos-vision")
  // live alias slots resolve to the slot that actually serves the same model
  assert.equal(canonicalModelId("deepseek-v4.1-flash-external"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("deepseek-v4-pro-external"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("deepseek-v4-pro-official"), "deepseek-v4.1-flash-official")
  // legacy display aliases from older plugin versions
  assert.equal(canonicalModelId("deepseek-v4-pro-202606"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017 (防降级)"), "deepseek-v4.1-flash-official")
  // unknown / removed / missing pass through
  assert.equal(canonicalModelId("main-auto"), "main-auto")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017"), "deepseek-v4-1-flash-261017")
  assert.equal(canonicalModelId("not-a-model"), "not-a-model")
  assert.equal(canonicalModelId(undefined), "")
  assert.equal(canonicalModelId(null), "")
  assert.equal(canonicalModelId(0), "deepseek-v4-flash-official")
})

test("displayModelId maps slots to display ids and leaves everything else alone", () => {
  assert.equal(displayModelId("deepseek-v4-flash-official"), "deepseek-v4.1-flash-1214")
  assert.equal(displayModelId("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-1017")
  assert.equal(displayModelId("deepseek-v4-flash-volcengine"), "deepseek-v4-flash-0731")
  assert.equal(displayModelId("hy3-preview-agent-real"), "hy4-flash")
  assert.equal(displayModelId("hunyuan-turbos-vision"), "qwen3.8-27b")
  assert.equal(displayModelId("hy4-flash"), "hy4-flash")
  assert.equal(displayModelId("app-auto"), "app-auto")
  assert.equal(displayModelId(undefined), "")
})

test("expectedServedModel: known slots map to display ids; our suffixes are stripped", () => {
  assert.equal(expectedServedModel("deepseek-v4-flash-official"), "deepseek-v4.1-flash-1214")
  assert.equal(expectedServedModel("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-1017")
  assert.equal(expectedServedModel("deepseek-v4-flash-volcengine"), "deepseek-v4-flash-0731")
  assert.equal(expectedServedModel("hy3-preview-agent-real"), "hy4-flash")
  assert.equal(expectedServedModel("hunyuan-turbos-vision"), "qwen3.8-27b")
  assert.equal(expectedServedModel("not-a-slot"), "not-a-slot")
  for (const suffix of OURS_DISPLAY_SUFFIXES) {
    assert.equal(expectedServedModel(`custom-model${suffix}`), "custom-model")
  }
  assert.deepEqual([...OURS_DISPLAY_SUFFIXES], ["-antidowngrade", "-external", "-official"])
})

test("unavailable denylist: only kimi-k2.5, trimmed and case-insensitive", () => {
  assert.deepEqual([...UNAVAILABLE_MODEL_IDS], ["kimi-k2.5"])
  for (const variant of ["kimi-k2.5", "kimi-k2.5 ", " kimi-k2.5", "\tkimi-k2.5\n", "Kimi-K2.5", "KIMI-K2.5 ", "Kimi-K2.5"]) {
    assert.equal(isUnavailableModel(variant), true, JSON.stringify(variant))
  }
  for (const ok of ["", undefined, null, "app-auto", "file-auto", "main-auto", "deepseek-v4.1-flash-official", "deepseek-v4.1-flash-1214", "qwen3.8-27b", "0", "hy4-flash"]) {
    assert.equal(isUnavailableModel(ok), false, JSON.stringify(ok))
  }
  assert.equal(isUnavailableModel(0), false)
})

test("fake served model label map and own-property matcher", () => {
  assert.deepEqual({ ...FAKE_SERVED_MODEL_LABELS }, { "deepseek-v4-flash-202605": "deepseek-v4-flash-official" })
  assert.equal(isFakeServedModelLabel("deepseek-v4-flash-202605"), true)
  for (const other of ["deepseek-v4.1-flash-official", "toString", "__proto__", "", null, undefined, 42]) {
    assert.equal(isFakeServedModelLabel(other), false, String(other))
  }
})

test("plugin options: exact keys, defaults, top placement, no description fields", () => {
  assert.equal(FIRST_LINE_OPTION_KEY, "提示词首行替换")
  assert.ok(Array.isArray(PLUGIN_OPTIONS))
  assert.deepEqual(PLUGIN_OPTIONS.map((o) => o.key), ["first_line_fallback", "first_line_always"])
  for (const option of PLUGIN_OPTIONS) {
    assert.match(option.key, /^[a-z0-9_-]{1,40}$/)
    assert.equal(typeof option.label, "string")
    assert.ok(option.label.trim().length > 0 && option.label.trim().length <= 60)
    assert.equal(typeof option.default, "boolean")
    assert.equal(option.placement, "top")
    assert.equal(option.description, undefined)
    assert.equal(option.descriptions, undefined)
    assert.ok(option.labels && typeof option.labels === "object")
    assert.ok(option.labels.zh)
    assert.ok(option.labels.zh.trim().length > 0 && option.labels.zh.length <= 24)
    if (option.labels["zh-TW"] !== undefined) {
      assert.ok(option.labels["zh-TW"].trim().length > 0 && option.labels["zh-TW"].length <= 60)
    }
  }
  const byKey = Object.fromEntries(PLUGIN_OPTIONS.map((o) => [o.key, o]))
  assert.equal(byKey.first_line_fallback.default, true)
  assert.equal(byKey.first_line_always.default, false)
  assert.ok(byKey.first_line_always.confirm)
  assert.ok(byKey.first_line_always.confirms?.zh)
  assert.equal(byKey.first_line_fallback.confirm, undefined, "fallback is the default safe branch, no confirm needed")
})
