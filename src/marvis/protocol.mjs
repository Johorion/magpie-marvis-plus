// Marvis upstream wire protocol: request headers and signing.
//
// Two upstream surfaces with two different auth schemes:
//   /v1/chat/completions  model gateway: Ual-Access-* identity headers + MarvisExt (uskey).
//                         No UAL signature headers here.
//   /v3/*                 business APIs: md5(query + timestamp + accessKey + nonce).
//
// Model gateway UA must be the Marvis agent UA (CLIENT); other UAs are blocked by risk control.

import { createHash, randomUUID } from "node:crypto"
import { ACCESS_KEY, BASE, BROWSER_UA, BUSINESS_ID, CLIENT } from "./catalog.mjs"
import { qimei36, uskeyOf } from "./fingerprint.mjs"
import { mintAvailable, mintError, mintUskey } from "./uskey.mjs"

/** Build bus_info in the exact field order the signing DLL expects. */
export function clientBusInfo({
  agentTag = "main",
  conversationId = "",
  responseId = "",
  scene = "agent_chat",
  model = "main-auto",
  nonce,
  openid,
} = {}) {
  return [
    "marvisAgentTag=" + (agentTag || "main"),
    "marvisConversationID=" + (conversationId || ""),
    "marvisResponseID=" + (responseId || ""),
    "marvisScene=" + (scene || "agent_chat"),
    "model=" + (model || "main-auto"),
    "nonce=" + (nonce || randomUUID()),
    "originOpenID=" + (openid || ""),
  ].join("&")
}

/** Compact JSON for Ual-Access-MarvisExt; field order is significant. */
export function marvisExt(acct, ctx = {}) {
  const qimei = qimei36()
  const nonce = ctx.nonce ?? randomUUID()
  return JSON.stringify({
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: "Windows-10-10.0.26200",
    guid: acct.guid ?? "",
    uskey: ctx.uskey ?? uskeyOf(BUSINESS_ID),
    nonce,
    reqScene: 1,
    taskType: "user",
    clientVersion: acct.clientVersion ?? "1.60.3400.795",
    isIoa: false,
  })
}

function headerUnavailable(detail) {
  const reason = String(detail || "未探测").trim()
  return new Error(
    `无法生成模型请求头：本机 uskey 签名不可用（${reason}）。` +
      "请检查 native/ 动态库与 native-manifest.json 是否完整。",
  )
}

/**
 * Full model gateway request headers. Each call mints a fresh uskey ticket; when native
 * signing is unavailable this throws instead of sending a random uskey.
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string, clientVersion?: string }} acct
 * @param {{ scene?: string, agentTag?: string, conversationId?: string, responseId?: string, model?: string }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function llmHeaders(acct, opts = {}) {
  const conversationId = opts.conversationId ?? "conv_" + randomUUID().replace(/-/g, "")
  const responseId = opts.responseId ?? "resp_" + randomUUID().replace(/-/g, "")
  const nonce = randomUUID()
  const ctx = {
    agentTag: opts.agentTag ?? "main",
    conversationId,
    responseId,
    scene: opts.scene ?? "agent_chat",
    model: opts.model ?? "main-auto",
    nonce,
  }

  let available = false
  try {
    available = await mintAvailable()
  } catch {
    available = false
  }
  if (!available) throw headerUnavailable(mintError || "本机签票通道未就绪")

  let ticket = ""
  try {
    ticket = await mintUskey(clientBusInfo({ ...ctx, openid: acct.openid }), acct)
  } catch {
    ticket = ""
  }
  if (!ticket) throw headerUnavailable(mintError || "签票返回空")

  const ext = marvisExt(acct, { ...ctx, uskey: ticket })
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": "Windows",
    "X-Stainless-Arch": "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Raw-Response": "true",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? "1",
    "Ual-Access-Guid": acct.guid ?? "",
    "Marvis-AgentTag": ctx.agentTag,
    "Marvis-Conversation-ID": ctx.conversationId,
    "Marvis-Response-ID": ctx.responseId,
    "Marvis-Scene": ctx.scene,
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
}

/** /v3/* business request signature: md5(query + timestamp + accessKey + nonce). */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

/** Full /v3/* business request headers. */
export function businessHeaders(acct, { query, method = "GET" } = {}) {
  void method
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? "1",
    "Ual-Access-Openid": acct.openid,
  }
}

/** Model gateway URL. */
export const CHAT_URL = `${BASE}/v1/chat/completions`
