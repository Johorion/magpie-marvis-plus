// Single source of truth for Marvis provider identity, model catalog, aliases and plugin options.
// Both magpie config and provider.models hooks derive from MODELS; never duplicate model metadata elsewhere.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

/** marvis provider id; must stay compatible with existing magpie routes and groups. */
export const PROVIDER = "marvis"

/** Provider display name shown on magpie cards. */
export const PROVIDER_NAME = "腾讯 Marvis TENCENT"

export const BASE = "https://yybadaccess.3g.qq.com"
export const BASE_V1 = `${BASE}/v1`
export const SDK = "@ai-sdk/openai-compatible"

export const BUSINESS_ID = "marvis_client"
/** Public accessKey compiled into the Marvis renderer; used only to sign /v3/* business requests. */
export const ACCESS_KEY = "fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi"

export const QQ_APP_ID = "1903794758"
export const WX_APP_ID = "wxb650708317d56f88"
export const REFRESH_PATH = "/marvis_client_login/marvis_refresh_token"

export const LOGIN_TYPE = Object.freeze({ QC: "1", WX: "2" })
export const CLIENT = "AsyncOpenAI/Python 2.32.0"
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Marvis/1.60.3800.108 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36"

export const REFRESH_LEAD_MS = 5 * 60_000
export const DEFAULT_OUTPUT_TOKENS = 32_000

/** Read the shared icon asset so auth.icon and package.json cannot drift. */
export const ICON = (() => {
  const path = fileURLToPath(new URL("../../assets/icon.png", import.meta.url))
  return `data:image/png;base64,${readFileSync(path).toString("base64")}`
})()

/**
 * Catalog entries. `slot` is the upstream Marvis model id; `id` is the magpie model id
 * exposed in routes and groups. Keep `id` stable: existing routing groups reference it.
 */
export const MODELS = Object.freeze([
  Object.freeze({
    slot: "deepseek-v4-flash-official",
    id: "deepseek-v4.1-flash-1214",
    label: "DeepSeek V4.1 Flash 1214",
    context: 1_000_000,
    output: 128_000,
    capabilities: Object.freeze({ reasoning: true, tools: true, vision: true, efforts: ["low", "high", "max"] }),
  }),
  Object.freeze({
    slot: "hy3-preview-agent-real",
    id: "hy4-flash",
    label: "HY4-Flash",
    context: 1_000_000,
    capabilities: Object.freeze({ reasoning: true, tools: true }),
  }),
  Object.freeze({
    slot: "hunyuan-turbos-vision",
    id: "qwen3.8-27b",
    label: "Qwen 3.8 27B",
    context: 32_000,
    capabilities: Object.freeze({ vision: true }),
  }),
  Object.freeze({
    slot: "deepseek-v4.1-flash-official",
    id: "deepseek-v4.1-flash-1017",
    label: "DeepSeek V4.1 Flash 1017",
    context: 1_000_000,
    output: 128_000,
    capabilities: Object.freeze({ reasoning: true, tools: true, vision: true, efforts: ["low", "high", "max"] }),
  }),
  Object.freeze({
    slot: "deepseek-v4-flash-volcengine",
    id: "deepseek-v4-flash-0731",
    label: "DeepSeek V4 Flash 0731",
    context: 1_000_000,
    output: 32_000,
    capabilities: Object.freeze({ reasoning: true, tools: true }),
  }),
  Object.freeze({
    slot: "hy4",
    id: "hy4",
    label: "hy4",
    context: 1_000_000,
    capabilities: Object.freeze({ reasoning: true, tools: true, vision: true }),
  }),
  Object.freeze({
    slot: "main-auto",
    id: "main-auto",
    label: "main-auto",
    context: 200_000,
    capabilities: Object.freeze({ reasoning: true, tools: true }),
  }),
  Object.freeze({
    slot: "hunyuan-2.0-instruct-20251111",
    id: "hunyuan-2.0-instruct-20251111",
    label: "hunyuan-2.0-instruct-20251111",
    context: 200_000,
    capabilities: Object.freeze({ reasoning: true }),
  }),
  Object.freeze({
    slot: "venus-vision-llm",
    id: "venus-vision-llm",
    label: "venus-vision-llm",
    context: 200_000,
    capabilities: Object.freeze({ reasoning: true, vision: true }),
  }),
])

export const DEFAULT_MODEL = "deepseek-v4-flash-official"

/** Slots served through Marvis' Anthropic-style /v1/messages endpoint. */
export const ANTHROPIC_MESSAGES_SLOTS = Object.freeze([
  "deepseek-v4-flash-official",
  "deepseek-v4.1-flash-official",
])

export const DISPLAY_BY_SLOT = Object.freeze(
  Object.fromEntries(MODELS.map((model) => [model.slot, model.id])),
)

export const SLOT_BY_DISPLAY = Object.freeze(
  Object.fromEntries(MODELS.map((model) => [model.id, model.slot])),
)

export const OURS_DISPLAY_SUFFIXES = Object.freeze(["-antidowngrade", "-external", "-official"])

/** Legacy numeric ids from the old array-shaped table: "0".."N" -> slot. */
export const MODEL_ALIASES = Object.freeze(
  Object.fromEntries(MODELS.map((model, index) => [String(index), model.slot])),
)

const LEGACY_DISPLAY_ALIASES = Object.freeze({
  "deepseek-v4-pro-202606": "deepseek-v4.1-flash-official",
  "deepseek-v4-1-flash-261017 (防降级)": "deepseek-v4.1-flash-official",
})

/** Live alias slots that route to the same actual model as a catalog slot. */
export const SLOT_ALIASES = Object.freeze({
  "deepseek-v4.1-flash-external": "deepseek-v4.1-flash-official",
  "deepseek-v4-pro-external": "deepseek-v4.1-flash-official",
  "deepseek-v4-pro-official": "deepseek-v4.1-flash-official",
})

export const UNAVAILABLE_MODEL_IDS = Object.freeze(["kimi-k2.5"])

/** Upstream fake model labels observed in response bodies. Key = fake label, value = origin slot. */
export const FAKE_SERVED_MODEL_LABELS = Object.freeze({
  "deepseek-v4-flash-202605": "deepseek-v4-flash-official",
})

export function isFakeServedModelLabel(name) {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(FAKE_SERVED_MODEL_LABELS, name)
}

/** Canonicalize any accepted request model name to the upstream slot id. */
export function canonicalModelId(model) {
  const id = String(model ?? "")
  return MODEL_ALIASES[id] ?? LEGACY_DISPLAY_ALIASES[id] ?? SLOT_ALIASES[id] ?? SLOT_BY_DISPLAY[id] ?? id
}

/** Upstream slot -> magpie model id. */
export function displayModelId(model) {
  const id = String(model ?? "")
  return DISPLAY_BY_SLOT[id] ?? id
}

export function expectedServedModel(slot) {
  const display = DISPLAY_BY_SLOT[slot] ?? slot
  for (const suffix of OURS_DISPLAY_SUFFIXES) {
    if (display.endsWith(suffix)) return display.slice(0, -suffix.length)
  }
  return display
}

export function isUnavailableModel(model) {
  const id = String(model ?? "").trim().toLowerCase()
  return UNAVAILABLE_MODEL_IDS.includes(canonicalModelId(id))
}

function variantsOf(efforts) {
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))
}

function commonMetadata(model) {
  const { capabilities } = model
  return {
    ...(capabilities.reasoning && capabilities.efforts ? { variants: variantsOf(capabilities.efforts) } : {}),
    limit: { context: model.context, output: model.output ?? DEFAULT_OUTPUT_TOKENS },
  }
}

/** OpenCode quick config shape used by the `config` hook (no login required). */
export function staticModels() {
  const out = {}
  for (const model of MODELS) {
    const { capabilities: cap } = model
    out[model.id] = {
      id: model.id,
      apiId: model.slot,
      name: model.label,
      attachment: Boolean(cap.vision),
      modalities: {
        input: cap.vision ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      tool_call: Boolean(cap.tools),
      reasoning: Boolean(cap.reasoning),
      ...commonMetadata(model),
      ...(cap.search ? { searches: true } : {}),
    }
  }
  return out
}

/** OpenCode provider.models shape. All five input modality booleans must be explicit. */
export function providerModels() {
  const out = {}
  for (const model of MODELS) {
    const { capabilities: cap } = model
    out[model.id] = {
      id: model.id,
      name: model.label,
      api: { id: model.slot, url: BASE_V1, npm: SDK },
      status: "active",
      capabilities: {
        reasoning: Boolean(cap.reasoning),
        attachment: Boolean(cap.vision),
        toolcall: Boolean(cap.tools),
        input: {
          text: true,
          image: Boolean(cap.vision),
          audio: false,
          video: false,
          pdf: false,
        },
        output: { text: true },
      },
      ...commonMetadata(model),
      ...(cap.search ? { searches: true } : {}),
    }
  }
  return out
}

export const FIRST_LINE_OPTION_KEY = "提示词首行替换"

export const PLUGIN_OPTIONS = Object.freeze([
  Object.freeze({
    key: "first_line_fallback",
    label: "Rewrite the first line when the upstream refuses it (403)",
    labels: {
      zh: "被上游拒绝时改写首行（403 时兜底重发）",
      "zh-TW": "被上游拒絕時改寫首行（403 時兜底重發）",
    },
    default: true,
    placement: "top",
  }),
  Object.freeze({
    key: "first_line_always",
    label: "Rewrite the first line of every request",
    labels: { zh: "每个请求都改写首行（文本在「选项」里）" },
    default: false,
    placement: "top",
    confirm:
      "Every request will have its system prompt's first line replaced, including the ones that would work as they are.",
    confirms: {
      zh: "之后每个请求的 system 首行都会被换掉，包括本来能正常通过的那些。",
    },
  }),
])
