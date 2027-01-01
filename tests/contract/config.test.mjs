// Config hook and model table merge contract (legacy slots, denylist, idempotence, user fields).

import test from "node:test"
import assert from "node:assert/strict"

import {
  staticModels,
  providerModels,
  canonicalModelId,
  displayModelId,
  isUnavailableModel,
  UNAVAILABLE_MODEL_IDS,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  BASE_V1,
} from "../../src/marvis/catalog.mjs"
import { mergeModels, configHook } from "../../src/magpie/config.mjs"

const defaults = staticModels()
const defaultKeys = Object.keys(defaults).sort()
const LEGACY_REAL_SLOTS = ["app-auto", "file-auto", "computer-auto", "browser-auto"]

function legacyModel(slot, context = 1_000_000) {
  return {
    id: slot,
    apiId: slot,
    name: slot,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    tool_call: true,
    reasoning: true,
    limit: { context, output: 32_000 },
  }
}

test("default catalog has exactly 9 public models; visible keys never use upstream slot ids", () => {
  assert.deepEqual(defaultKeys, ["deepseek-v4-flash-0731", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214", "hunyuan-2.0-instruct-20251111", "hy4", "hy4-flash", "main-auto", "qwen3.8-27b", "venus-vision-llm"])
  assert.equal(Object.keys(defaults).length, 9)
  assert.equal(Object.keys(providerModels()).length, 9)
  for (const [key, model] of [...Object.entries(staticModels()), ...Object.entries(providerModels())]) {
    assert.notEqual(key, "deepseek-v4.1-flash-official")
    assert.notEqual(model.id, "deepseek-v4.1-flash-official")
    assert.notEqual(model.name, "deepseek-v4.1-flash-official")
    assert.equal(LEGACY_REAL_SLOTS.includes(key), false)
  }
  assert.ok(Object.values(staticModels()).some((m) => m.apiId === "deepseek-v4.1-flash-official"))
  assert.ok(Object.values(providerModels()).some((m) => m.api?.id === "deepseek-v4.1-flash-official"))
})

test("configHook: no existing provider declares provider with static model table (no login needed)", async () => {
  const cfg = {}
  await configHook()(cfg)
  const p = cfg.provider[PROVIDER]
  assert.ok(p)
  assert.equal(p.name, PROVIDER_NAME)
  assert.equal(p.npm, SDK)
  assert.equal(p.api, BASE_V1)
  assert.deepEqual(Object.keys(p.models), Object.keys(defaults))
  assert.deepEqual(p.models, defaults)
  for (const m of Object.values(p.models)) {
    assert.ok(Array.isArray(m.modalities.input))
    assert.ok(m.modalities.input.includes("text"))
    assert.ok(Array.isArray(m.modalities.output))
    assert.equal(typeof m.tool_call, "boolean")
    assert.equal(m.toolcall, undefined)
    assert.equal(typeof m.attachment, "boolean")
    assert.equal(typeof m.reasoning, "boolean")
    assert.equal(typeof m.limit.context, "number")
    assert.equal(typeof m.limit.output, "number")
  }
})

test("configHook: existing provider name/npm/api are preserved; missing ones are filled", async () => {
  const cfg = {
    provider: {
      [PROVIDER]: { name: "我改的名字", npm: "@custom/npm", api: "https://custom.example.com/v1", models: {} },
    },
  }
  await configHook()(cfg)
  const p = cfg.provider.marvis
  assert.equal(p.name, "我改的名字")
  assert.equal(p.npm, "@custom/npm")
  assert.equal(p.api, "https://custom.example.com/v1")
  assert.deepEqual(Object.keys(p.models).sort(), defaultKeys)

  const partial = { provider: { marvis: {} } }
  await configHook()(partial)
  assert.equal(partial.provider.marvis.name, PROVIDER_NAME)
  assert.equal(partial.provider.marvis.npm, SDK)
  assert.equal(partial.provider.marvis.api, BASE_V1)
  assert.deepEqual(Object.keys(partial.provider.marvis.models).sort(), defaultKeys)
})

test("configHook and mergeModels are idempotent", async () => {
  const cfg = {}
  await configHook()(cfg)
  const first = structuredClone(cfg)
  await configHook()(cfg)
  assert.deepEqual(cfg, first)
  await configHook()(cfg)
  assert.deepEqual(cfg, first)

  const user = {
    "deepseek-v4.1-flash-official ": { id: "deepseek-v4.1-flash-official ", name: "deepseek-v4.1-flash-official ", limit: { context: 2_000_000 } },
    "app-auto ": legacyModel("app-auto "),
    "kimi-k2.5 ": legacyModel("kimi-k2.5 "),
  }
  const once = mergeModels(defaults, user)
  const twice = mergeModels(defaults, once)
  const thrice = mergeModels(defaults, twice)
  assert.deepEqual(twice, once)
  assert.deepEqual(thrice, twice)
})

test("mergeModels object form: denylist kimi-k2.5 is removed and never replaced with another model", () => {
  const user = { ...defaults, "kimi-k2.5": legacyModel("kimi-k2.5", 128_000) }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["kimi-k2.5"], undefined)
  assert.deepEqual(Object.keys(merged).filter((k) => /kimi/i.test(k)), [])
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  assert.equal(merged["deepseek-v4.1-flash-1214"].apiId, "deepseek-v4-flash-official")
  assert.deepEqual([...UNAVAILABLE_MODEL_IDS], ["kimi-k2.5"])
})

test("mergeModels array form: trailing denylist entry is removed", () => {
  const user = [...Object.values(defaults), legacyModel("kimi-k2.5", 128_000)]
  const merged = mergeModels(defaults, user)
  assert.equal(merged["kimi-k2.5"], undefined)
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
})

test("mergeModels denylist handles trimmed and case variants (object and array)", () => {
  const variants = ["kimi-k2.5 ", " kimi-k2.5", "\tkimi-k2.5\n", "Kimi-K2.5", "KIMI-K2.5", "Kimi-K2.5 "]
  for (const key of variants) {
    const merged = mergeModels(defaults, { ...defaults, [key]: legacyModel(key) })
    assert.deepEqual(Object.keys(merged).filter((k) => /kimi/i.test(k)), [], JSON.stringify(key))
    assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  }
  for (const variant of ["kimi-k2.5 ", "Kimi-K2.5", "\tKIMI-K2.5\n"]) {
    const merged = mergeModels(defaults, [...Object.values(defaults), legacyModel(variant)])
    assert.deepEqual(Object.keys(merged).filter((k) => /kimi/i.test(k)), [], JSON.stringify(variant))
    assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  }
  for (const variant of ["kimi-k2.5 ", " Kimi-K2.5", "\tKIMI-K2.5\n"]) {
    assert.equal(isUnavailableModel(variant), true)
  }
})

test("mergeModels keeps legacy real slots outside the display catalog (object form)", () => {
  const user = Object.fromEntries(LEGACY_REAL_SLOTS.map((slot) => [slot, legacyModel(slot)]))
  const merged = mergeModels(defaults, user)
  for (const slot of LEGACY_REAL_SLOTS) {
    assert.ok(merged[slot], `${slot} must be kept`)
    assert.equal(merged[slot].id, slot)
    assert.equal(merged[slot].name, slot)
    assert.equal(merged[slot].apiId, slot)
    assert.equal(merged[slot].limit.context, 1_000_000)
  }
  for (const key of defaultKeys) assert.ok(merged[key])
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, ...LEGACY_REAL_SLOTS].sort())
})

test("mergeModels keeps legacy real slots (array form) and with denylist mixed in", () => {
  const user = [...Object.values(defaults), legacyModel("app-auto"), legacyModel("kimi-k2.5")]
  const merged = mergeModels(defaults, user)
  assert.ok(merged["app-auto"])
  assert.equal(merged["app-auto"].id, "app-auto")
  assert.equal(merged["app-auto"].name, "app-auto")
  assert.equal(merged["kimi-k2.5"], undefined)
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "app-auto"].sort())

  const mixed = mergeModels(defaults, {
    ...defaults,
    "app-auto": legacyModel("app-auto"),
    "file-auto": legacyModel("file-auto"),
    "kimi-k2.5": legacyModel("kimi-k2.5"),
  })
  assert.ok(mixed["app-auto"])
  assert.ok(mixed["file-auto"])
  assert.equal(mixed["kimi-k2.5"], undefined)
  assert.deepEqual(Object.keys(mixed).sort(), [...defaultKeys, "app-auto", "file-auto"].sort())
})

test("mergeModels normalizes slot-name keys to display ids while keeping apiId slot", () => {
  const merged = mergeModels(defaults, {
    "deepseek-v4.1-flash-official": {
      id: "deepseek-v4.1-flash-official",
      name: "deepseek-v4.1-flash-official",
      limit: { context: 2_000_000 },
    },
  })
  assert.equal(merged["deepseek-v4.1-flash-official"], undefined, "slot id must not remain a model key")
  const model = merged["deepseek-v4.1-flash-1017"]
  assert.ok(model)
  assert.equal(model.id, "deepseek-v4.1-flash-1017")
  assert.equal(model.name, "deepseek-v4.1-flash-1017", "slot name must not be used as display name")
  assert.equal(model.apiId, "deepseek-v4.1-flash-official")
  assert.equal(model.limit.context, 2_000_000, "user override kept")
  assert.equal(typeof model.limit.output, "number", "missing default field filled")
})

test("mergeModels normalizes padded slot keys without leaving padded keys behind", () => {
  const padded = ["deepseek-v4.1-flash-official ", " deepseek-v4.1-flash-official", "\tdeepseek-v4.1-flash-official\n"]
  for (const key of padded) {
    const merged = mergeModels(defaults, {
      [key]: { id: key, name: key, limit: { context: 2_000_000 } },
    })
    assert.equal(merged[key], undefined, JSON.stringify(key))
    assert.equal(merged["deepseek-v4.1-flash-official"], undefined)
    const model = merged["deepseek-v4.1-flash-1017"]
    assert.ok(model, JSON.stringify(key))
    assert.equal(model.id, "deepseek-v4.1-flash-1017")
    assert.equal(model.name, "deepseek-v4.1-flash-1017")
    assert.equal(model.apiId, "deepseek-v4.1-flash-official")
    assert.equal(model.limit.context, 2_000_000)
  }
})

test("mergeModels normalizes legacy numeric keys 0..2 to display ids with apiId slot", () => {
  const list = Object.values(defaults)
  const user = Object.fromEntries(list.map((m, i) => [String(i), { ...m, id: String(i), name: String(i) }]))
  const merged = mergeModels(defaults, user)
  assert.deepEqual(Object.keys(merged).filter((k) => /^\d+$/.test(k)), [])
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  for (const key of defaultKeys) {
    assert.equal(merged[key].id, key)
    assert.equal(merged[key].name, key)
  }
  assert.equal(merged["deepseek-v4.1-flash-1214"].apiId, "deepseek-v4-flash-official")
  assert.equal(merged["qwen3.8-27b"].apiId, "hunyuan-turbos-vision")
})

test("mergeModels array form: positional items without id merge by index; own ids win over position", () => {
  const positional = mergeModels(defaults, [
    { name: "我的模型", limit: { context: 5 } },
    null,
    "garbage",
  ])
  const first = positional["deepseek-v4.1-flash-1214"]
  assert.equal(first.name, "我的模型")
  assert.equal(first.id, "deepseek-v4.1-flash-1214")
  assert.equal(first.apiId, "deepseek-v4-flash-official")
  assert.equal(first.limit.context, 5)
  assert.equal(typeof first.limit.output, "number")
  assert.deepEqual(Object.keys(positional).sort(), defaultKeys)

  const withIds = mergeModels(defaults, [
    { id: "hy4-flash", name: "移到第一位", limit: { context: 9 } },
    { id: "deepseek-v4.1-flash-1214", name: "第二位", limit: { context: 8 } },
  ])
  assert.equal(withIds["hy4-flash"].name, "移到第一位")
  assert.equal(withIds["hy4-flash"].limit.context, 9)
  assert.equal(withIds["deepseek-v4.1-flash-1214"].name, "第二位")
  assert.equal(withIds["deepseek-v4.1-flash-1214"].limit.context, 8)
  assert.equal(withIds["qwen3.8-27b"].name, "Qwen 3.8 27B", "unmatched default appended")
})

test("mergeModels user fields win; missing default fields are filled; extra fields preserved", () => {
  const merged = mergeModels(defaults, {
    "deepseek-v4.1-flash-1214": {
      id: "deepseek-v4.1-flash-1214",
      name: "我的 V4.1 Flash",
      limit: { context: 2_000_000 },
      modalities: { input: ["text"] },
      reasoning: false,
      customField: "keep-me",
    },
  })
  const model = merged["deepseek-v4.1-flash-1214"]
  assert.equal(model.name, "我的 V4.1 Flash")
  assert.equal(model.id, "deepseek-v4.1-flash-1214")
  assert.equal(model.apiId, "deepseek-v4-flash-official")
  assert.equal(model.limit.context, 2_000_000)
  assert.equal(model.limit.output, 128_000)
  assert.deepEqual(model.modalities, { input: ["text"], output: ["text"] })
  assert.equal(model.reasoning, false)
  assert.equal(model.customField, "keep-me")
  assert.equal(model.tool_call, true, "missing user field keeps the default value")
})

test("mergeModels custom display names are trimmed; unknown model ids are kept as-is", () => {
  const merged = mergeModels(defaults, {
    hy3: { id: "hy3", name: "  我的模型  ", limit: { context: 640_000 } },
  })
  assert.equal(merged.hy3.name, "我的模型")
  assert.equal(merged.hy3.id, "hy3")
  assert.equal(merged.hy3.apiId, "hy3")
  assert.equal(merged.hy3.limit.context, 640_000)
})

test("mergeModels kept legacy slots preserve user field overrides", () => {
  const merged = mergeModels(defaults, {
    "app-auto": { ...legacyModel("app-auto"), limit: { context: 640_000, output: 16_000 }, reasoning: false },
  })
  assert.equal(merged["app-auto"].limit.context, 640_000)
  assert.equal(merged["app-auto"].limit.output, 16_000)
  assert.equal(merged["app-auto"].reasoning, false)
})

test("mergeModels output never exposes slot ids as key/id/name (except apiId/api.id)", () => {
  const user = {
    ...defaults,
    "app-auto": legacyModel("app-auto"),
    "deepseek-v4.1-flash-official": { id: "deepseek-v4.1-flash-official", name: "deepseek-v4.1-flash-official" },
  }
  const merged = mergeModels(defaults, user)
  for (const [key, model] of Object.entries(merged)) {
    if (key === "app-auto") continue
    assert.notEqual(key, "deepseek-v4.1-flash-official")
    assert.notEqual(model.id, "deepseek-v4.1-flash-official")
    assert.notEqual(model.name, "deepseek-v4.1-flash-official")
  }
  assert.equal(merged["deepseek-v4.1-flash-1214"].apiId, "deepseek-v4-flash-official")
  assert.equal(merged["deepseek-v4.1-flash-1017"].apiId, "deepseek-v4.1-flash-official")
})

test("mergeModels handles empty/missing user tables by filling defaults; ignores non-object entries", () => {
  for (const user of [undefined, null, {}, []]) {
    const merged = mergeModels(defaults, user)
    assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  }
  const ignored = mergeModels(defaults, { a: null, b: "str", c: [], d: 42 })
  assert.deepEqual(Object.keys(ignored).sort(), defaultKeys)
  assert.deepEqual(mergeModels(defaults, []), mergeModels(defaults, {}))
})

test("mergeModels array legacy shape: digit ids and legacy real slots coexist", () => {
  const merged = mergeModels(defaults, [
    { id: "0", name: "0", limit: { context: 2_000_000 } },
    legacyModel("app-auto"),
    { id: "kimi-k2.5", name: "kimi-k2.5" },
    { id: "2", name: "2", limit: { context: 40_000 } },
  ])
  assert.equal(merged["0"], undefined)
  assert.equal(merged["2"], undefined)
  assert.equal(merged["deepseek-v4.1-flash-1214"].name, "deepseek-v4.1-flash-1214")
  assert.equal(merged["deepseek-v4.1-flash-1214"].limit.context, 2_000_000)
  assert.equal(merged["qwen3.8-27b"].limit.context, 40_000)
  assert.ok(merged["app-auto"])
  assert.equal(merged["kimi-k2.5"], undefined)
  assert.ok(merged["hy4-flash"], "missing default appended")
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "app-auto"].sort())
})

test("configHook: existing array-shaped models convert to merged map and keep user overrides", async () => {
  const cfg = {
    provider: {
      marvis: {
        name: "我改的名字",
        npm: "@ai-sdk/openai-compatible",
        api: "https://custom.example.com/v1",
        models: [
          {
            id: "deepseek-v4.1-flash-1214",
            name: "我的 V4.1 Flash",
            limit: { context: 2_000_000, output: 64_000 },
            modalities: { input: ["text"], output: ["text"] },
            tool_call: true,
            attachment: false,
            reasoning: true,
          },
          legacyModel("app-auto"),
          legacyModel("kimi-k2.5 "),
        ],
      },
    },
  }
  await configHook()(cfg)
  const p = cfg.provider.marvis
  assert.equal(p.name, "我改的名字")
  assert.equal(p.api, "https://custom.example.com/v1")
  assert.ok(!Array.isArray(p.models), "array models are normalized to an object map")
  const main = p.models["deepseek-v4.1-flash-1214"]
  assert.equal(main.limit.context, 2_000_000)
  assert.equal(main.limit.output, 64_000)
  assert.equal(main.name, "我的 V4.1 Flash")
  assert.equal(main.id, "deepseek-v4.1-flash-1214")
  assert.equal(main.apiId, "deepseek-v4-flash-official")
  assert.deepEqual(main.modalities, { input: ["text"], output: ["text"] })
  assert.equal(main.attachment, false)
  assert.ok(p.models["app-auto"])
  assert.equal(p.models["kimi-k2.5"], undefined)
  assert.ok(p.models["qwen3.8-27b"], "defaults missing from user are appended")
})

test("configHook: removing a default model from user config re-adds it on merge", async () => {
  const user = Object.fromEntries(
    Object.entries(defaults)
      .filter(([id]) => id !== "qwen3.8-27b")
      .map(([id, m]) => [id, id === "deepseek-v4.1-flash-1214" ? { ...m, limit: { ...m.limit, context: 2_000_000 } } : m]),
  )
  const cfg = { provider: { marvis: { models: user } } }
  await configHook()(cfg)
  assert.equal(cfg.provider.marvis.models["deepseek-v4.1-flash-1214"].limit.context, 2_000_000)
  assert.ok(cfg.provider.marvis.models["qwen3.8-27b"])
})

test("canonicalModelId / displayModelId helpers agree with merge normalization", () => {
  assert.equal(canonicalModelId("0"), "deepseek-v4-flash-official")
  assert.equal(canonicalModelId("2"), "hunyuan-turbos-vision")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-1214"), "deepseek-v4-flash-official")
  assert.equal(displayModelId("deepseek-v4-flash-official"), "deepseek-v4.1-flash-1214")
  assert.equal(displayModelId("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-1017")
  assert.equal(displayModelId("deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(canonicalModelId("deepseek-v4-pro-202606"), "deepseek-v4.1-flash-official")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017 (防降级)"), "deepseek-v4.1-flash-official")
})
