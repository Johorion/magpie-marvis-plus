// config hook: declares the marvis provider and merges the static model table.
// User-edited fields always win; the default catalog only fills gaps and appends new models.
// Unavailable models (denylist) are dropped; everything else outside the catalog is kept as-is.

import {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  BASE_V1,
  staticModels,
  canonicalModelId,
  displayModelId,
  isUnavailableModel,
} from "../marvis/catalog.mjs"

function trimmedText(value) {
  return value === undefined || value === null ? "" : String(value).trim()
}

function toDisplayName(value) {
  return displayModelId(canonicalModelId(trimmedText(value)))
}

function matchDefaultKey(defaults, ...values) {
  for (const value of values) {
    const key = trimmedText(value)
    if (key === "") continue
    const direct = displayModelId(key)
    if (defaults[direct]) return direct
    const aliased = toDisplayName(key)
    if (defaults[aliased]) return aliased
  }
  return undefined
}

function isBareIndex(value) {
  return value !== undefined && value !== null && /^\d+$/.test(String(value).trim())
}

function keepableId(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue
    const text = String(value).trim()
    if (text === "" || isBareIndex(text)) continue
    return text
  }
  return undefined
}

function isUnavailableEntry(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === "") continue
    if (isUnavailableModel(value)) return true
  }
  return false
}

function normalizeName(rawName, id) {
  const name = trimmedText(rawName)
  return name === "" || toDisplayName(name) !== name ? id : name
}

function mergeModel(userModel, defaultModel, id) {
  const merged = { ...(defaultModel ?? {}), ...(userModel ?? {}) }
  merged.id = id
  merged.apiId = canonicalModelId(userModel?.apiId ?? defaultModel?.apiId ?? id)
  merged.limit = { ...(defaultModel?.limit ?? {}), ...(userModel?.limit ?? {}) }
  if (userModel?.modalities || defaultModel?.modalities) {
    merged.modalities = { ...(defaultModel?.modalities ?? {}), ...(userModel?.modalities ?? {}) }
  }
  merged.name = normalizeName(merged.name, id)
  return merged
}

function keepModel(userModel, id) {
  const kept = { ...(userModel ?? {}) }
  kept.id = id
  kept.name = normalizeName(kept.name, id)
  if (kept.apiId === undefined || kept.apiId === null || kept.apiId === "") kept.apiId = id
  return kept
}

export function mergeModels(defaults, user) {
  const defaultIds = Object.keys(defaults)
  const out = {}
  const seen = new Set()

  if (Array.isArray(user)) {
    user.forEach((um, index) => {
      if (!um || typeof um !== "object" || Array.isArray(um)) return
      const positional = defaultIds[index]
      const hasOwnId = um.id !== undefined && um.id !== null && um.id !== ""
      const matched = hasOwnId
        ? matchDefaultKey(defaults, um.id, um.apiId)
        : positional && defaults[positional]
          ? positional
          : undefined
      if (matched) {
        out[matched] = mergeModel(um, defaults[matched], matched)
        seen.add(matched)
        return
      }
      if (isUnavailableEntry(um.id, um.apiId)) return
      const id = hasOwnId ? keepableId(um.id, um.apiId) : undefined
      if (!id) return
      out[id] = keepModel(um, id)
      seen.add(id)
    })
  } else if (user && typeof user === "object") {
    for (const [key, um] of Object.entries(user)) {
      if (!um || typeof um !== "object" || Array.isArray(um)) continue
      const matched = matchDefaultKey(defaults, key, um.id, um.apiId)
      if (matched) {
        out[matched] = mergeModel(um, defaults[matched], matched)
        seen.add(matched)
        continue
      }
      if (isUnavailableEntry(key, um.id, um.apiId)) continue
      const id = keepableId(key, um.id, um.apiId)
      if (!id) continue
      out[id] = keepModel(um, id)
      seen.add(id)
    }
  }

  for (const id of defaultIds) {
    if (!seen.has(id)) out[id] = mergeModel(undefined, defaults[id], id)
  }
  return out
}

export function configHook() {
  return async (cfg) => {
    cfg.provider ??= {}
    const existing = cfg.provider[PROVIDER]

    if (!existing) {
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE_V1,
        models: staticModels(),
      }
      return
    }

    existing.name ??= PROVIDER_NAME
    existing.npm ??= SDK
    existing.api ??= BASE_V1
    existing.models = mergeModels(staticModels(), existing.models)
  }
}
