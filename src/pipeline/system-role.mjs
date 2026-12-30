// Marvis started rejecting every non-empty system/developer message with HTTP 403
// {"code":4100406,"msg":"非法请求"} (observed 2026-12-30). Upstream only takes user/assistant/tool
// roles: the same request passes once those messages are sent as user. Rewrite their role in place
// (same position, same content) and drop the ones that carry no content.

export function isBlankMessageContent(content) {
  if (content === null || content === undefined) return true
  if (typeof content === "string") return content.trim() === ""
  if (!Array.isArray(content)) return false
  for (const part of content) {
    if (typeof part === "string") {
      if (part.trim() !== "") return false
    } else if (part && typeof part === "object") {
      if (part.type !== "text" || String(part.text ?? "").trim() !== "") return false
    }
  }
  return true
}

export function systemMessagesAsUser(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const out = []
  for (const message of messages) {
    if (message && typeof message === "object" && (message.role === "system" || message.role === "developer")) {
      changed = true
      if (!isBlankMessageContent(message.content)) out.push({ ...message, role: "user" })
      continue
    }
    out.push(message)
  }
  return changed ? out : messages
}
