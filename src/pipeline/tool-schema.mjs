// Normalize OpenAI-compatible tool schemas for Marvis strict validation.
// Marvis rejects a function.parameters object that omits top-level type:"object".

function withObjectType(schema) {
  if (!schema || typeof schema !== "object") return schema
  if (Array.isArray(schema)) {
    let changed = false
    const out = schema.map((item) => {
      const next = withObjectType(item)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : schema
  }

  let changed = false
  const out = { ...schema }
  if (out.properties && typeof out.properties === "object" && !out.type) {
    out.type = "object"
    changed = true
  }

  for (const key of ["properties", "patternProperties"]) {
    const map = out[key]
    if (!map || typeof map !== "object" || Array.isArray(map)) continue
    const next = {}
    let mapChanged = false
    for (const [name, child] of Object.entries(map)) {
      const value = withObjectType(child)
      next[name] = value
      if (value !== child) mapChanged = true
    }
    if (mapChanged) {
      out[key] = next
      changed = true
    }
  }

  for (const key of ["items", "additionalProperties", "not", "if", "then", "else"]) {
    if (out[key] && typeof out[key] === "object") {
      const next = withObjectType(out[key])
      if (next !== out[key]) {
        out[key] = next
        changed = true
      }
    }
  }

  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(out[key])) {
      const next = withObjectType(out[key])
      if (next !== out[key]) {
        out[key] = next
        changed = true
      }
    }
  }

  return changed ? out : schema
}

export { withObjectType }

/** Add missing object types under tools[].function.parameters; returns the same array when unchanged. */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return tools
  let changed = false
  const out = tools.map((tool) => {
    if (!tool || typeof tool !== "object") return tool
    const fn = tool.function
    if (!fn || typeof fn !== "object" || !fn.parameters) return tool
    const parameters = withObjectType(fn.parameters)
    if (parameters === fn.parameters) return tool
    changed = true
    return { ...tool, function: { ...fn, parameters } }
  })
  return changed ? out : tools
}
