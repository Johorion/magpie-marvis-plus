// Redact credentials and auth headers from text that may surface in error messages.

const PATTERNS = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]"],
  [/\b(Ual-Access-[A-Za-z-]+)(\s*[:=]\s*)[^\s,;}"']+/gi, "$1$2[REDACTED]"],
  [
    /("?(?:access[_-]?token|refresh[_-]?token|accessToken|refreshToken|uskey|openid)"?\s*[:=]\s*"?)[^"\s,;}]+/gi,
    "$1[REDACTED]",
  ],
  [/\b(?:sk|key)-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]"],
]

export function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "")
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement)
  return text
}

export function redactHeaders(headers = {}) {
  const entries =
    headers && typeof headers.forEach === "function" && !Array.isArray(headers)
      ? (() => {
          const list = []
          headers.forEach((value, key) => list.push([key, value]))
          return list
        })()
      : Array.isArray(headers)
        ? headers
        : Object.entries(headers ?? {})
  const out = {}
  for (const [key, value] of entries) {
    const name = String(key)
    out[name] = /authorization|token|openid|uskey|marvisext|cookie|signature/i.test(name)
      ? "[REDACTED]"
      : redactText(value)
  }
  return out
}
