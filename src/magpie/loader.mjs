// auth.loader: intercepts outgoing Marvis model-gateway requests.
// Per request: normalize body, sign a fresh uskey via llmHeaders, merge headers case-insensitively,
// map upstream failures, rewrite echoed model names, and always return the response unread so
// streaming is preserved.

import {
  BASE_V1,
  DEFAULT_MODEL,
  DISPLAY_BY_SLOT,
  canonicalModelId,
  isUnavailableModel,
} from "../marvis/catalog.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { createRequestGate, RiskCooldownError, retryAfterMsOf } from "../marvis/request-gate.mjs"
import { releaseOnEnd } from "../pipeline/sse.mjs"
import { firstLineOption, withFirstLineInBody, firstLineInBody } from "../pipeline/first-line.mjs"
import { normalizeTools } from "../pipeline/tool-schema.mjs"
import { chatAvailable, rememberEndpoint } from "../marvis/endpoint.mjs"
import { InvalidImageError, normalizeMessages } from "../pipeline/images.mjs"
import { rewriteServedModelResponse } from "../pipeline/echo-model.mjs"
import {
  ANTHROPIC_VERSION,
  messagesUrlFor,
  openAiCompletionToSse,
  toAnthropicRequest,
  translateMessagesResponse,
  usesMessagesEndpoint,
} from "../pipeline/anthropic.mjs"
import {
  classifyUpstreamError,
  errorResponse,
  signInExpiredResponse,
  modelUnavailableResponse,
  upstreamRpcResponse,
  CONTENT_FILTER_HINT,
  RISK_BLOCK_HINT,
} from "../pipeline/error-map.mjs"
import { redactText } from "../infra/redact.mjs"

const COMPLETION_PATH = /\/(?:chat\/completions|messages|responses)\b(?!\/)/
const BODY_DEPENDENT_HEADERS = new Set(["content-length", "content-encoding"])

/** Raised when llmHeaders cannot build the request headers (e.g. missing native signing). */
class HeaderUnavailable extends Error {}
/** 429 while the shared cooldown is armed; the gateway can back off instead of hammering upstream. */
function cooldownResponse(remainingMs) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
  return errorResponse(
    429,
    "risk_blocked",
    `本机风控冷却中：暂停向 Marvis 发送请求 ${seconds} 秒。` +
      "多账号共享同一设备 / 出口，冷却结束前所有账号的请求都会在本地拦截（不发上游），" +
      "立刻重试或切换账号不会绕过限制，反而可能延长风控。\n" +
      RISK_BLOCK_HINT,
    { "Retry-After": String(seconds) },
  )
}

function hasModelId(value) {
  return value != null && String(value) !== ""
}

/** Stable, cheap signature for a prepared request body, used only for the short-lived RPC fallback memory. */
function payloadSignature(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`
}

/** The same prepared request without `stream` (the Anthropic bridge then omits the field), or null for non-JSON. */
function withoutStreamFlag(raw) {
  try {
    const json = JSON.parse(raw)
    if (!json || typeof json !== "object" || Array.isArray(json)) return null
    delete json.stream
    return JSON.stringify(json)
  } catch {
    return null
  }
}

/** Extract the credentials the model gateway expects from the stored auth object. */
function credsOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    openid: String(meta.openid ?? auth?.uid ?? ""),
    accessToken: String(auth?.access ?? auth?.key ?? ""),
    guid: String(meta.guid ?? ""),
    loginType: String(meta.loginType ?? "1"),
  }
}

/** Upstream may send SSE under text/plain; normalize the content type only for SSE-shaped responses. */
function normalizeStreaming(res, wantsStream) {
  const ct = res.headers.get("content-type") ?? ""
  const looksSse =
    /event-stream/i.test(ct) ||
    (wantsStream && !/json/i.test(ct) && (!ct || /text\/plain/i.test(ct)))
  if (res.body && looksSse && !/event-stream/i.test(ct)) {
    const headers = new Headers(res.headers)
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(res.body, { status: res.status, headers })
  }
  return res
}

/** Merge caller headers under our fresh auth headers without duplicating names (e.g. UA). */
function mergeHeaders(ours, incoming, payloadChanged) {
  const oursLower = new Set(Object.keys(ours).map((key) => key.toLowerCase()))
  const merged = {}
  if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
    incoming.forEach((value, key) => {
      if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
    })
  } else if (Array.isArray(incoming)) {
    for (const [key, value] of incoming) {
      if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
    }
  } else {
    for (const [key, value] of Object.entries(incoming ?? {})) {
      if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
    }
  }
  Object.assign(merged, ours)
  if (payloadChanged) {
    for (const key of Object.keys(merged)) {
      if (BODY_DEPENDENT_HEADERS.has(key.toLowerCase())) delete merged[key]
    }
  }
  return merged
}

/** Two active accounts at two requests each: the shared lane allows four requests in flight. */
const SHARED_MAX_IN_FLIGHT = 4

/** Internal slots that still answer on /v1/messages (tried in order when 5104002 hits). */
export const ALIVE_FALLBACK_MODELS = ["main-auto", "observation-compress-model", "qwen-memory-compression-int8"]

// Requests that are too big for the /v1/messages fallback slot (> ~200KB gets 3000101):
// keep system + the newest messages, drop the oldest history until it fits.
export const TRIM_LIMIT = 150_000

export function trimTooBigMessages(json, limit = TRIM_LIMIT) {
  if (!json || !Array.isArray(json.messages)) return null
  const size = JSON.stringify(json).length
  if (size <= limit) return null
  const msgs = json.messages
  const isSys = (m) => m && (m.role === "system" || m.role === "developer")
  const sysLen = msgs.filter(isSys).reduce((n, m) => n + JSON.stringify(m).length, 0)
  const toolsLen = Array.isArray(json.tools) ? JSON.stringify(json.tools).length : 0
  const budget = Math.max(limit - sysLen - toolsLen - 200, 20_000)
  const keep = []
  let used = 0
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (isSys(msgs[i])) continue
    const len = JSON.stringify(msgs[i]).length
    if (keep.length && used + len > budget) break
    keep.unshift(msgs[i])
    used += len
  }
  // The kept slice must not start with a tool result or an assistant tool_calls turn.
  while (
    keep.length &&
    (keep[0].role === "tool" ||
      (keep[0].role === "assistant" && Array.isArray(keep[0].tool_calls) && keep[0].tool_calls.length))
  ) {
    keep.shift()
  }
  if (!keep.length) return null
  const sys = msgs.filter(isSys)
  const dropped = msgs.length - keep.length - sys.length
  if (dropped <= 0) return null
  const next = { ...json, messages: [...sys, ...keep] }
  return { json: next, dropped, kept: keep.length, before: size, after: JSON.stringify(next).length }
}

const CONTEXT_OVERFLOW_RX =
  /3000100|max\s*input\s*token|context\s*(?:window|capacity|length|limit|overflow)|input\s+(?:is\s+)?too\s+long/i
const OUTPUT_BUDGET_FIELDS = ["max_tokens", "max_completion_tokens"]
const MIN_RETRY_OUTPUT_BUDGET = 1024

function contextOverflowCap() {
  const n = Number(process.env.MARVIS_CTX_RETRY_MAX_OUTPUT)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8192
}

export function looksLikeContextOverflow(text) {
  return CONTEXT_OVERFLOW_RX.test(String(text || ""))
}

/** Copy of the body with the explicit output budget halved (capped), or null when nothing to lower. */
export function withReducedOutputBudget(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null
  let next = null
  for (const field of OUTPUT_BUDGET_FIELDS) {
    const raw = json[field]
    const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN
    if (!Number.isFinite(value) || value <= 0) continue
    const target = Math.max(MIN_RETRY_OUTPUT_BUDGET, Math.min(contextOverflowCap(), Math.floor(value / 2)))
    if (target >= value) continue
    next = next || { ...json }
    next[field] = target
  }
  return next
}

export function loaderHook(input, options = {}, deps = {}) {
  // One gate for every account: risk blocks are device-wide, so all accounts share one lane.
  const requestGate =
    deps.requestGate ??
    createRequestGate(process.env.MARVIS_MAX_IN_FLIGHT ? {} : { maxInFlight: SHARED_MAX_IN_FLIGHT })
  // Gates without the newer helpers (tests, older hosts) keep the old request-spacing meaning.
  const slotOf = typeof requestGate.acquire === "function" ? requestGate.acquire.bind(requestGate) : null
  /**
   * Requests already in flight when a risk code arrives each see the code. The first one arms the
   * lane and cuts its slots; the rest belong to the same wave, so they only keep the window open
   * instead of doubling the wait from 60 seconds straight toward the ten-minute cap.
   */
  const applyRisk = (retryAfterMs) => {
    if (requestGate.riskRemaining() > 0 && typeof requestGate.noteBurst === "function") {
      return requestGate.noteBurst(undefined, retryAfterMs)
    }
    return requestGate.noteRisk(undefined, retryAfterMs)
  }
  // A stream attempt answered with upstream RPC 5104002 marks this exact body as stream-intolerant
  // for a short while, so the host's own retries go straight to the non-stream lane instead of
  // multiplying upstream calls (stream + fallback on every try).
  const rpcStreamRefused = new Map()
  const RPC_STREAM_REFUSED_TTL_MS = 180_000
  const RPC_STREAM_REFUSED_MAX = 16
  const markRpcStreamRefused = (key) => {
    const now = Date.now()
    for (const [entry, until] of rpcStreamRefused) if (until <= now) rpcStreamRefused.delete(entry)
    rpcStreamRefused.set(key, now + RPC_STREAM_REFUSED_TTL_MS)
    while (rpcStreamRefused.size > RPC_STREAM_REFUSED_MAX) {
      rpcStreamRefused.delete(rpcStreamRefused.keys().next().value)
    }
  }
  const rpcStreamRefusedNow = (key) => {
    const until = rpcStreamRefused.get(key)
    if (until === undefined) return false
    if (until > Date.now()) return true
    rpcStreamRefused.delete(key)
    return false
  }
  return async (getAuth) => {
    const auth = await getAuth()
    const creds = credsOf(auth)
    if (!creds.accessToken || !creds.openid) {
      return {}
    }
    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        const firstLine = firstLineOption(input, options)
        const legacyBridge = process.env.MARVIS_LEGACY_MESSAGES_BRIDGE === "1"
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
        const chatOk = deps.chatAvailable ? deps.chatAvailable(creds.openid) : chatAvailable(creds.openid)

        // Non-completion requests pass through untouched; upstream has no /models endpoint.
        if (!COMPLETION_PATH.test(url)) {
          return fetch(target, init)
        }

        // While the shared cooldown is armed nothing is sent upstream from any account.
        const initialCooldown = requestGate.riskRemaining()
        if (initialCooldown > 0) return cooldownResponse(initialCooldown)

        let slot = null
        /** Finish a request: an error answer gives its slot back; a 200 keeps it until its body ends. */
        const finish = (res, { keep = false } = {}) => {
          if (!slot) return res
          const current = slot
          slot = null
          if (!keep || !res?.body) {
            current.release()
            return res
          }
          // Length keeps an untouched body as it was; a streamed answer is chunked anyway.
          const headers = new Headers(res.headers)
          headers.delete("content-encoding")
          return new Response(
            releaseOnEnd(res.body, (broken) => {
              current.release()
              if (broken) requestGate.noteActivity?.()
            }),
            { status: res.status, statusText: res.statusText, headers },
          )
        }
        // Every upstream attempt signs a fresh one-shot uskey.
        const callUpstream = async (payload, { wantStream = wantsStream } = {}) => {
          if (slotOf) {
            slot = await slotOf()
          } else {
            const remaining = requestGate.riskRemaining()
            if (remaining > 0) throw new RiskCooldownError(remaining)
            await requestGate.acquire()
            const afterWait = requestGate.riskRemaining()
            if (afterWait > 0) throw new RiskCooldownError(afterWait)
          }
          try {
            let headers
            let upstreamUrl = chatOk ? url : url.replace(/\/chat\/completions\b/, "/messages")
            let messagesBridge = false
            let bridgeModel = DEFAULT_MODEL
            try {
              let model = DEFAULT_MODEL
              let parsedPayload = null
              try {
                parsedPayload = JSON.parse(payload)
                model = String(parsedPayload?.model ?? DEFAULT_MODEL)
                bridgeModel = model
              } catch {
                /* non-JSON payload signs with the default slot */
              }
              headers = await llmHeaders(creds, { scene: "agent_chat", agentTag: "main", model })
              // Default: new MarvisExt protocol (504-char pure-JS uskey, loginType 6, reqScene 0)
              // calls the model gateway directly on /v1/chat/completions. The legacy Anthropic
              // /v1/messages bridge is kept only for regression tests behind an explicit switch.
              if (
                legacyBridge &&
                parsedPayload &&
                typeof parsedPayload === "object" &&
                !Array.isArray(parsedPayload) &&
                usesMessagesEndpoint(model)
              ) {
                headers = { ...headers, "anthropic-version": ANTHROPIC_VERSION }
                upstreamUrl = messagesUrlFor(url)
                payload = JSON.stringify(toAnthropicRequest(parsedPayload))
                messagesBridge = true
              }
            } catch (err) {
              throw new HeaderUnavailable(redactText(err?.message ?? String(err)))
            }
            // Re-check after minting: another request may have hit a risk block while the uskey was
            // being signed. Do not let a queued request slip upstream during the cooldown window.
            const afterMint = requestGate.riskRemaining()
            if (afterMint > 0) throw new RiskCooldownError(afterMint)
            const merged = mergeHeaders(headers, init?.headers, payload !== init?.body)
            const upstreamRes = await fetch(upstreamUrl, { ...init, body: payload, headers: merged })
            if (messagesBridge && upstreamRes.ok) {
              return await translateMessagesResponse(upstreamRes, {
                model: DISPLAY_BY_SLOT[canonicalModelId(bridgeModel)] ?? bridgeModel,
                wantsStream: wantStream,
              })
            }
            return upstreamRes
          } catch (err) {
            // No response came back, so the slot must not stay taken by an aborted attempt.
            const current = slot
            slot = null
            current?.release()
            throw err
          }
        }

        const riskBlockedResponse = (text, retryAfterMs = 0) => {
          const cooldownMs = applyRisk(retryAfterMs)
          const seconds = Math.max(1, Math.ceil(cooldownMs / 1000))
          return errorResponse(
            503,
            "risk_blocked",
            `${RISK_BLOCK_HINT}\n原始返回：${redactText(text.slice(0, 300))}\n` +
              `本机已开启 ${seconds} 秒风控冷却：期间所有账号的 Marvis 请求都会暂停，` +
              "避免重试风暴扩大限制；放在一边等它自己恢复好过立刻重试。",
            { "Retry-After": String(seconds) },
          )
        }

        /** Classify an error response without consuming the original stream twice. */
        const classifyErrorResponse = async (res) => {
          let text = ""
          try {
            text = await res.clone().text()
          } catch {
            /* fall back to status-only classification */
          }
          return { text, kind: classifyUpstreamError(res.status, text) }
        }

        let requestedModel = null
        let wantsStream = false
        let bridgedSlot = false

        const callFailureResponse = (err) => {
          if (err instanceof RiskCooldownError) return cooldownResponse(err.remainingMs)
          if (err instanceof HeaderUnavailable) {
            return errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`)
          }
          return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${redactText(err?.message ?? err)}`)
        }

        /** A real successful answer; a stream client gets real OpenAI SSE chunks synthesized from a JSON completion. */
        const finishSuccess = async (res) => {
          requestGate.noteSuccess()
          const contentType = res.headers.get("content-type") ?? ""
          if (wantsStream && bridgedSlot && !/text\/event-stream/i.test(contentType)) {
            let completion = null
            try {
              const rewritten = await rewriteServedModelResponse(res, requestedModel, false)
              completion = JSON.parse(await rewritten.text())
            } catch {
              completion = null
            }
            if (!completion || typeof completion !== "object" || !Array.isArray(completion.choices)) {
              finish(null)
              return errorResponse(
                502,
                "rpc_fallback_unreadable",
                "上游非流式重试返回了无法识别的响应，无法转换为 OpenAI 流式分片。",
              )
            }
            const sse = openAiCompletionToSse(completion, { model: requestedModel ?? completion.model })
            return finish(
              new Response(sse, {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
              }),
              { keep: true },
            )
          }
          let rewritten = await rewriteServedModelResponse(res, requestedModel, wantsStream)
          return normalizeStreaming(finish(rewritten, { keep: true }), wantsStream)
        }

        // 403 fallback: replace the system first line with the configured text and retry once.
        const retryWithFallbackFirstLine = async (json) => {
          const next = withFirstLineInBody(json, firstLine.text)
          if (next === json) return null
          let retry
          try {
            retry = await callUpstream(JSON.stringify(next))
          } catch (err) {
            if (err instanceof RiskCooldownError) throw err
            return null
          }
          if (retry.ok) {
            requestGate.noteSuccess()
            // The retry's response replaces the 403 and owns the slot until its body ends.
            let replaced = await rewriteServedModelResponse(retry, requestedModel, wantsStream)
            return normalizeStreaming(finish(replaced, { keep: true }), wantsStream)
          }
          // A retry that gets blocked must not be reported as a content-filter failure: that would
          // hide the risk signal and leave the lane's cooldown unarmed.
          const { text, kind } = await classifyErrorResponse(retry)
          if (kind === "risk_blocked") {
            return finish(riskBlockedResponse(text, retryAfterMsOf(retry.headers.get("retry-after"))))
          }
          if (kind === "auth_expired") return finish(signInExpiredResponse())
          // Not a content filter after all: give the slot back and answer with the first response.
          finish(null)
          return null
        }

        let body = init?.body
        let requestJson = null
        let unavailableModel = null
        if (typeof body === "string") {
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* non-JSON body is forwarded as-is */
          }
          if (json && typeof json === "object") {
            requestJson = json
            let changed = false
            wantsStream = json.stream === true
            const rawModel = typeof json.model === "string" && json.model.trim() !== "" ? json.model : null
            const canonical = canonicalModelId(json.model)
            bridgedSlot = legacyBridge && usesMessagesEndpoint(canonical)
            const displayModel = Object.prototype.hasOwnProperty.call(DISPLAY_BY_SLOT, canonical)
              ? DISPLAY_BY_SLOT[canonical]
              : null
            requestedModel = displayModel ?? rawModel ?? (canonical || DEFAULT_MODEL)
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              unavailableModel = String(json.model)
            }
            if (unavailableModel === null) {
              const tools = normalizeTools(json.tools)
              if (tools !== json.tools) {
                json.tools = tools
                changed = true
              }
              try {
                const messages = await normalizeMessages(json.messages)
                if (messages !== json.messages) {
                  json.messages = messages
                  changed = true
                }
              } catch (err) {
                if (err instanceof InvalidImageError) {
                  return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
                }
                throw err
              }
              if (firstLine.mode === "always") {
                const forced = withFirstLineInBody(json, firstLine.text)
                if (forced !== json) {
                  json = forced
                  changed = true
                }
              }
              // 2027-01-02 直通：system / tools / messages 原样发。账号不是白号时改走 /v1/messages；
              // 请求太大时丢掉最早的历史（半黑号实测 > ~200KB 会 3000101）。
              if (!chatOk && !legacyBridge) {
                const trimmed = trimTooBigMessages(json)
                if (trimmed) {
                  json = trimmed.json
                  changed = true
                }
              }
            }
            requestJson = json
            if (changed) body = JSON.stringify(json)
          }
        }

        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel, DISPLAY_BY_SLOT[DEFAULT_MODEL] ?? DEFAULT_MODEL)
        }

        const streamKey = bridgedSlot && wantsStream && typeof body === "string" ? payloadSignature(body) : null
        const nonStreamBody = streamKey !== null ? withoutStreamFlag(body) : null
        const rememberedNonStream =
          streamKey !== null && nonStreamBody !== null && rpcStreamRefusedNow(streamKey) ? nonStreamBody : null
        const primaryBody = rememberedNonStream ?? body

        let response
        try {
          response = await callUpstream(primaryBody, {
            wantStream: rememberedNonStream !== null ? false : wantsStream,
          })
        } catch (err) {
          return callFailureResponse(err)
        }

        if (response.ok) {
          if (!legacyBridge) rememberEndpoint(creds.openid, chatOk ? "chat" : "messages")
          // The slot stays taken until the response body ends: one streaming answer is one request.
          return await finishSuccess(response)
        }

        // Error path only: read the error body to classify it; successful bodies are never read here.
        const { text, kind } = await classifyErrorResponse(response)

        // 半黑号走 /v1/messages：5104002（槽位后端没了）→ 换还活着的内部槽位重发一次
        if (
          !chatOk &&
          !legacyBridge &&
          response.status === 500 &&
          /5104002/.test(text) &&
          requestJson &&
          typeof requestJson.model === "string"
        ) {
          finish(null)
          for (const alt of ALIVE_FALLBACK_MODELS) {
            if (alt === requestJson.model) continue
            let r2 = null
            try {
              r2 = await callUpstream(JSON.stringify({ ...requestJson, model: alt }), { wantStream: wantsStream })
            } catch {
              r2 = null
            }
            if (r2 && r2.ok) return await finishSuccess(r2)
            finish(null)
          }
        }

        // 上下文超限（3000100）：输入 + 输出预算超容量 → 降输出预算重试一次；还是不行 502
        if (looksLikeContextOverflow(text)) {
          const reduced = requestJson ? withReducedOutputBudget(requestJson) : null
          if (reduced) {
            finish(null)
            try {
              const r2 = await callUpstream(JSON.stringify(reduced), { wantStream: wantsStream })
              if (r2.ok) return await finishSuccess(r2)
              finish(null)
            } catch {
              /* fall through to the 502 */
            }
          }
          return finish(
            errorResponse(
              502,
              "context_overflow",
              "Marvis 这一发拒收：输入历史 + 输出预算超过模型上下文容量（3000100 / max input token）。" +
                (reduced ? "已自动降低输出预算重试一次仍被拒；" : "请求里没有可再降低的输出预算；") +
                "请缩短历史消息或调小 max_tokens / max_completion_tokens。原始返回：" +
                redactText(text.slice(0, 200)),
            ),
          )
        }

        // 额度耗尽：402 / 3000001 → 429（宿主换账号）
        if (response.status === 402 || /3000001|token\s*不足|额度不足/i.test(text)) {
          return finish(
            errorResponse(
              429,
              "quota_exhausted",
              "这个 Marvis 账号的令牌额度已用完（上游 402 / 3000001），已交给宿主换下一个账号。",
            ),
          )
        }
        // 3000101（瞬时 invalid parameter）→ 503 可重试，交给宿主换账号 / 重试
        if (response.status === 400 && /3000101/.test(text)) {
          return finish(
            errorResponse(
              503,
              "upstream_transient_invalid_parameter",
              "上游瞬时 invalid parameter（3000101），已交给宿主换下一个账号重试。",
            ),
          )
        }

        switch (kind) {
          case "auth_expired":
            return finish(signInExpiredResponse())
          case "risk_blocked": {
            // 4100404 是设备指纹风控：换一枚现申请的 qimei36 再打一次（uskey 每次现签）。
            finish(null)
            let retry = null
            try {
              retry = await callUpstream(primaryBody, { wantStream: wantsStream })
            } catch {
              retry = null
            }
            if (retry && retry.ok) return await finishSuccess(retry)
            if (retry) {
              const failure = await classifyErrorResponse(retry)
              if (failure.kind === "risk_blocked") {
                return finish(riskBlockedResponse(failure.text, retryAfterMsOf(retry.headers.get("retry-after"))))
              }
              if (failure.kind === "auth_expired") return finish(signInExpiredResponse())
            }
            return finish(riskBlockedResponse(text, retryAfterMsOf(response.headers.get("retry-after"))))
          }
          case "model_unavailable":
            return finish(
              errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${redactText(text.slice(0, 300))}`),
            )
          case "content_filtered": {
            if (
              firstLine.mode === "blocked" &&
              requestJson &&
              firstLineInBody(requestJson) !== firstLine.text
            ) {
              // The first response is replaced by the retry; let its slot go before a new attempt.
              finish(null)
              try {
                const retried = await retryWithFallbackFirstLine(requestJson)
                if (retried) return retried
              } catch (err) {
                finish(null)
                if (err instanceof RiskCooldownError) return cooldownResponse(err.remainingMs)
                throw err
              }
            }
            return finish(errorResponse(403, "content_filtered", CONTENT_FILTER_HINT))
          }
          case "upstream_rpc": {
            // Only the bridged slot's streaming attempt is degraded, and only once: resend the exact
            // same semantic request without `stream`, never trimming system or tools. The host's own
            // retries of this body go straight to the non-stream lane through rpcStreamRefused.
            if (rememberedNonStream === null && bridgedSlot && wantsStream && nonStreamBody !== null) {
              markRpcStreamRefused(streamKey)
              finish(null)
              let retry
              try {
                retry = await callUpstream(nonStreamBody, { wantStream: false })
              } catch (err) {
                finish(null)
                return callFailureResponse(err)
              }
              if (retry.ok) return await finishSuccess(retry)
              const failure = await classifyErrorResponse(retry)
              finish(null)
              if (failure.kind === "risk_blocked") {
                return finish(riskBlockedResponse(failure.text, retryAfterMsOf(retry.headers.get("retry-after"))))
              }
              if (failure.kind === "auth_expired") return finish(signInExpiredResponse())
              return finish(upstreamRpcResponse(retry.status, redactText(failure.text.slice(0, 1000))))
            }
            return finish(upstreamRpcResponse(response.status, redactText(text.slice(0, 1000))))
          }
          default: {
            // The error body was decoded above; strip original body-coding headers before returning plain text.
            const headers = new Headers(response.headers)
            headers.delete("content-length")
            headers.delete("content-encoding")
            return finish(new Response(text || null, { status: response.status, headers }))
          }
        }
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf }
