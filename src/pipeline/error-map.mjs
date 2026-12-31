// Pure error classification and JSON error response helpers for the Marvis loader.

export const AUTH_EXPIRED = /4100403|登录态过期|未登录/
export const RISK_BLOCK = /4100404|风控拦截/
export const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i
export const CONTENT_FILTER_PATTERN = /非法请求|permission_error/i
/** Marvis server-side dependency RPC failure, reported as HTTP 500 with code 5104002. */
export const UPSTREAM_RPC = /5104002|服务端依赖RPC接口报错|RPC调用报错/

export const CONTENT_FILTER_HINT =
  "上游以 403 非法请求（如 4100406）拒绝了这次请求：这不是密钥或登录问题。" +
  "Marvis 现在不接受非空的 system/developer 消息（插件已转成 user 发送），且单次请求最多接受 2 个工具" +
  "（插件已把超过 2 个工具的请求折叠成 marvis_call_tool 并在回包还原）；若仍被拒，" +
  "可能是请求里还有其它上游不接受的角色，或 system / tools 过大。请把请求原文带到 QQ 群 451129479。"

export const RISK_BLOCK_HINT =
  "上游风控拦截：这是 Marvis 按设备指纹 / 出口判的风控（不是登录失效、也不是密钥错）。" +
  "偶发一次通常是短时风控，冷却后的第一次请求一般能过；如果连续每次都是这句，说明这台机器 / 这个出口被盯上了 —— " +
  "停几分钟、别并发打，或换个网络出口（换账号没用：同一设备的多个账号会一起被拦）。"

export const UPSTREAM_RPC_HINT =
  "上游 Marvis 返回 5104002（服务端依赖的 RPC 接口报错）：这是上游内部依赖调用失败，" +
  "不是登录态过期、风控或模型名问题。客户端是流式请求时，插件最多自动改用非流式重发一次；" +
  "仍失败可稍后重试，或减少 system / tools 体积后再试。"

/**
 * Classify a non-OK upstream response. The caller decides whether to attempt the
 * one-shot first-line fallback retry before using `content_filtered`.
 *
 * @returns {"auth_expired" | "risk_blocked" | "model_unavailable" | "content_filtered" | "upstream_rpc" | "passthrough"}
 */
export function classifyUpstreamError(status, text) {
  if (AUTH_EXPIRED.test(text) || status === 401) return "auth_expired"
  if (RISK_BLOCK.test(text)) return "risk_blocked"
  if (MODEL_ISSUE.test(text) || status === 404) return "model_unavailable"
  if (status === 403 && CONTENT_FILTER_PATTERN.test(text)) return "content_filtered"
  if (UPSTREAM_RPC.test(text)) return "upstream_rpc"
  return "passthrough"
}

export function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** Readable error for upstream RPC 5104002; keeps the upstream status and its original body excerpt. */
export function upstreamRpcResponse(status, text) {
  const raw = String(text ?? "").slice(0, 1000)
  return errorResponse(
    Number.isInteger(status) && status >= 400 ? status : 500,
    "upstream_rpc",
    `${UPSTREAM_RPC_HINT}\n原始返回：${raw}`,
  )
}

export function signInExpiredResponse(message = "Marvis 登录态已过期，请重新登录。") {
  return errorResponse(401, "sign_in_expired", message, { "X-Magpie-Sign-In": "expired" })
}

export function modelUnavailableResponse(id, exampleModel) {
  return errorResponse(
    404,
    "model_unavailable",
    `模型「${String(id).slice(0, 120)}」已被标记为持续不可用（上游稳定失败），` +
      `这次请求没有发往上游。请在模型列表里重新选择一个真实模型名条目（例如 ${exampleModel}）。`,
  )
}
