// Account endpoint tiers (2027-01-02, aligned with marvis2api 0.6.x).
//
// Upstream decides per account what it will accept:
//   - "chat"     : /v1/chat/completions answers 200 -> white account (all models, native tools)
//   - "messages" : chat is rejected (403 / 4100406) but /v1/messages answers 200
//                  -> half-black account (only the internal slots listed below survive)
//   - "blocked"  : neither endpoint answers -> black account (switch account)
//
// Probe results live in <magpie config>/marvis-plus-endpoint.json:
//   { "<openid>": { "endpoint": "chat" | "messages" | "blocked", "chatStatus": 200, "slot": "main-auto", "at": "<iso>" } }
// The loader reads this file per request: no record means "not chat" (use /v1/messages), same
// default as upstream. Probes are run by scripts/probe-endpoint.mjs (or by anything calling
// probeAccount()).

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { BASE } from "./catalog.mjs"
import { llmHeaders } from "./protocol.mjs"

export const ENDPOINT_TTL_MS = 30 * 60 * 1000
/** Internal slots that are still alive on /v1/messages (probed in this order). */
export const PROBE_MESSAGE_SLOTS = ["main-auto", "observation-compress-model", "qwen-memory-compression-int8"]
/** The chat/completions probe model (any model works for a white account). */
export const PROBE_CHAT_MODEL = "deepseek-v4-flash-official"

export function configDir() {
  return (
    process.env.MAGPIE_CONFIG ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "") ||
    join(process.env.HOME || homedir() || "/root", ".config", "magpie")
  )
}

export function endpointFile() {
  return join(configDir(), "marvis-plus-endpoint.json")
}

export function readEndpointMap() {
  try {
    if (!existsSync(endpointFile())) return {}
    const d = JSON.parse(readFileSync(endpointFile(), "utf8"))
    return d && typeof d === "object" && !Array.isArray(d) ? d : {}
  } catch {
    return {}
  }
}

export function writeEndpointMap(map) {
  try {
    writeFileSync(endpointFile(), JSON.stringify(map, null, 2))
  } catch {
    /* not fatal: next request just treats the account as unknown */
  }
}

/** The stored tier record for an openid, or null. */
export function endpointOf(openid) {
  const map = readEndpointMap()
  const rec = map[String(openid || "")]
  return rec && typeof rec === "object" ? rec : null
}

/** Only a confirmed white account ("chat") may use /v1/chat/completions. */
export function chatAvailable(openid) {
  const rec = endpointOf(openid)
  return Boolean(rec && rec.endpoint === "chat")
}

/** Record the outcome of a successful request so the tier keeps learning without a probe. */
export function rememberEndpoint(openid, endpoint) {
  const id = String(openid || "")
  if (!id) return
  const map = readEndpointMap()
  const prev = map[id] && typeof map[id] === "object" ? map[id] : {}
  if (prev.endpoint === endpoint) {
    map[id] = { ...prev, at: prev.at || new Date().toISOString() }
    return
  }
  map[id] = { ...prev, endpoint, at: new Date().toISOString() }
  writeEndpointMap(map)
}

/** One tiny non-stream call; returns the HTTP status (0 = could not build headers or network failure). */
export async function probeCall(acct, path, model) {
  const hex = Math.random().toString(16).slice(2, 18)
  let headers
  try {
    headers = await llmHeaders(acct, {
      scene: "agent_chat",
      agentTag: "main",
      conversationId: "conv_" + hex,
      responseId: "resp_" + hex,
      model,
    })
  } catch {
    return 0
  }
  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: "只回复:ok" }],
    max_tokens: 8,
    stream: false,
  })
  try {
    const r = await fetch(`${BASE}${path}`, { method: "POST", headers, body, signal: AbortSignal.timeout(20_000) })
    await r.text().catch(() => "")
    return r.status
  } catch {
    return 0
  }
}

/**
 * Tiered probe: chat/completions 200 -> chat; else /v1/messages (alive internal slots) 200 ->
 * messages; else blocked.
 * @returns {Promise<{ endpoint: "chat"|"messages"|"blocked", chatStatus: number, slot?: string }>}
 */
export async function probeAccount(acct) {
  const chat = await probeCall(acct, "/v1/chat/completions", PROBE_CHAT_MODEL)
  if (chat === 200) return { endpoint: "chat", chatStatus: 200 }
  for (const slot of PROBE_MESSAGE_SLOTS) {
    const st = await probeCall(acct, "/v1/messages", slot)
    if (st === 200) return { endpoint: "messages", chatStatus: chat, slot }
  }
  return { endpoint: "blocked", chatStatus: chat }
}

/** Probe every account (sequentially, small pause between accounts) and write the state file. */
export async function probeAll(accounts, { pauseMs = 600 } = {}) {
  const map = readEndpointMap()
  const out = []
  for (const account of accounts) {
    const r = await probeAccount(account.acct ?? account)
    const openid = account.openid ?? account.acct?.openid ?? ""
    map[openid] = { ...r, at: new Date().toISOString() }
    writeEndpointMap(map)
    out.push({ accountId: account.accountId ?? openid, openid, ...r })
    if (pauseMs > 0) await new Promise((s) => setTimeout(s, pauseMs))
  }
  return out
}
