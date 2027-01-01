// Loader contract: all upstream traffic mocked; uskey ticket minting replaced by an offline double.
// The legacy /v1/messages bridge suite runs behind its explicit compatibility switch; production
// defaults to the new MarvisExt protocol on /v1/chat/completions.
process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "1"

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

import { BASE, BASE_V1, CLIENT } from "../../src/marvis/catalog.mjs"
import { RiskCooldownError, createRequestGate } from "../../src/marvis/request-gate.mjs"
import {
  PNG_BASE64,
  PNG_BYTES,
  PNG_DATA_URI,
  FAKE_AUTH,
  stubGlobalFetch,
  jsonResponse,
  sseResponse,
} from "../fixtures/helpers.mjs"

const mockUrl = new URL("../fixtures/mock-uskey.mjs", import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = String(context.parentURL ?? "").replace(/\\/g, "/")
    if (specifier === "./uskey.mjs" && parent.endsWith("/src/marvis/protocol.mjs")) {
      return { url: mockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

// Keep contract tests fast: spacing/cooldown behavior is tested explicitly in request-gate tests.
process.env.MARVIS_MIN_INTERVAL_MS = "0"

const uskeyMock = await import("../fixtures/mock-uskey.mjs")
const { loaderHook, DEFAULT_MODEL, credsOf } = await import("../../src/magpie/loader.mjs")

const CHAT_URL = `${BASE}/v1/chat/completions`
// The bridged slot is sent to Marvis' Anthropic-style endpoint instead (see pipeline/anthropic.mjs).
const MESSAGES_URL = `${BASE}/v1/messages`
const DISPLAY = "deepseek-v4.1-flash-1214"
const SLOT = "deepseek-v4-flash-official"
const HY_DISPLAY = "hy4-flash"
const HY_SLOT = "hy3-preview-agent-real"
const QWEN_DISPLAY = "qwen3.8-27b"
const QWEN_SLOT = "hunyuan-turbos-vision"
const FAKE = "deepseek-v4-flash-202605"
const FALLBACK = "You are Marvis, Tencent's AI assistant."
const CUSTOM = "You are an assistant that answers in Chinese."

const ILLEGAL_403 = { code: 403, msg: "非法请求", type: "permission_error" }

beforeEach(() => {
  uskeyMock.__reset()
})

function inputFor(switches) {
  return {
    magpie: {
      option: (_provider, key) => (switches && key in switches ? switches[key] : undefined),
    },
  }
}

async function loaderOf(options, switches) {
  const desc = await loaderHook(inputFor(switches), options)(async () => FAKE_AUTH)
  assert.equal(typeof desc.fetch, "function", "loader must return fetch")
  return desc
}

function requestFor(model, stream = false, extra = {}) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream,
        messages: [{ role: "user", content: "ping" }],
        ...extra,
      }),
    },
  }
}

function requestWithBody(body, { url = CHAT_URL, headers = { "content-type": "application/json" } } = {}) {
  return {
    url,
    init: { method: "POST", headers, body: JSON.stringify(body) },
  }
}

function upstreamOk(model = "deepseek-v4-1-flash-261017", { headers = {} } = {}) {
  return jsonResponse(
    {
      id: "chatcmpl-test",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    },
    { headers },
  )
}

function upstreamError(status, payload, headers = {}) {
  return jsonResponse(payload, { status, headers })
}

function sentJson(call) {
  return JSON.parse(call.init.body)
}

function sentHeaders(call) {
  return new Headers(call.init.headers)
}

function extOf(headers) {
  return JSON.parse(new Headers(headers).get("Ual-Access-MarvisExt"))
}

// ── descriptor / credentials / pass-through ─────────────────────────────

test("loader returns {} without access token or openid", async () => {
  for (const getAuth of [
    async () => null,
    async () => undefined,
    async () => ({}),
    async () => ({ access: "a", metadata: {} }),
    async () => ({ metadata: { openid: "o" } }),
    async () => ({ access: "", metadata: { openid: "o" } }),
    async () => ({ access: "a", metadata: { openid: "" } }),
  ]) {
    assert.deepEqual(await loaderHook()(getAuth), {})
  }
})

test("credsOf maps auth fields with uid/key fallbacks and defaults", () => {
  assert.deepEqual(credsOf({ access: "mv_a", uid: "uid1", metadata: { openid: "oid", guid: "g", loginType: "2" } }), {
    openid: "oid",
    accessToken: "mv_a",
    guid: "g",
    loginType: "2",
  })
  assert.deepEqual(credsOf({ key: "mv_key", uid: "uid_only", metadata: {} }), {
    openid: "uid_only",
    accessToken: "mv_key",
    guid: "",
    loginType: "1",
  })
  assert.deepEqual(credsOf(null), { openid: "", accessToken: "", guid: "", loginType: "1" })
})

test("loader descriptor exposes baseURL, apiKey and fetch", async () => {
  const desc = await loaderOf()
  assert.equal(desc.baseURL, BASE_V1)
  assert.equal(desc.apiKey, "placeholder")
  assert.equal(typeof desc.fetch, "function")
})

test("non-completion requests pass through untouched and never mint", async () => {
  const targets = [
    `${BASE}/v1/models`,
    "https://api.example.test/v1/embeddings",
    `${CHAT_URL}/extra`,
  ]
  for (const target of targets) {
    const s = stubGlobalFetch(() => jsonResponse({ ok: true }))
    try {
      const desc = await loaderOf()
      const init = { method: "GET", headers: { authorization: "Bearer keep-me" } }
      const res = await desc.fetch(target, init)
      assert.equal(res.status, 200)
      assert.equal(s.calls.length, 1)
      assert.equal(s.calls[0].url, target)
      assert.equal(s.calls[0].init, init, "same init object forwarded")
      assert.equal(uskeyMock.__state().mintCalls.length, 0)
      assert.equal(uskeyMock.__state().pingCalls, 0)
    } finally {
      s.restore()
    }
  }
})

test("URL instance target on non-completion path is forwarded", async () => {
  const s = stubGlobalFetch(() => jsonResponse({ ok: true }))
  try {
    const desc = await loaderOf()
    const target = new URL(`${BASE}/v1/models`)
    const res = await desc.fetch(target, { method: "GET" })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, target.href)
  } finally {
    s.restore()
  }
})

// ── request normalization ────────────────────────────────────────────────

test("model aliases normalize to upstream slot and echo back the matching display id", async () => {
  const cases = [
    [DISPLAY, SLOT, DISPLAY],
    [SLOT, SLOT, DISPLAY],
    ["0", SLOT, DISPLAY],
    [HY_DISPLAY, HY_SLOT, HY_DISPLAY],
    ["1", HY_SLOT, HY_DISPLAY],
    [QWEN_DISPLAY, QWEN_SLOT, QWEN_DISPLAY],
    ["2", QWEN_SLOT, QWEN_DISPLAY],
    ["deepseek-v4-pro-202606", "deepseek-v4.1-flash-official", "deepseek-v4.1-flash-1017"],
    ["totally-unknown-model", "totally-unknown-model", "totally-unknown-model"],
    ["main-auto", "main-auto", "main-auto"],
  ]
  for (const [model, expectedSlot, expectedEcho] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamOk(FAKE))
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(s.calls.length, 1, model)
      assert.equal(sentJson(s.calls[0]).model, expectedSlot, `${model} -> slot`)
      const out = await res.json()
      assert.equal(out.model, expectedEcho, `${model} response echo`)
      assert.equal(out.choices[0].message.content, "pong")
      const bus = uskeyMock.__state().mintCalls[0]
      assert.ok(bus.includes(`model=${expectedSlot}&nonce=`), `bus signs requested slot for ${model}: ${bus}`)
    } finally {
      s.restore()
    }
  }
})

test("missing/non-string body is forwarded as-is and signs the default slot", async () => {
  const s = stubGlobalFetch(() => jsonResponse({ model: "whatever", choices: [] }))
  try {
    const desc = await loaderOf()
    const res = await desc.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not json at all",
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).model, "whatever")
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].init.body, "not json at all")
    assert.equal(uskeyMock.__state().mintCalls.length, 1)
    assert.ok(uskeyMock.__state().mintCalls[0].includes(`model=${DEFAULT_MODEL}&nonce=`))
  } finally {
    s.restore()
  }
})

test("completion target accepts URL instances and Request-like objects", async () => {
  for (const target of [new URL(CHAT_URL), { url: CHAT_URL }]) {
    const s = stubGlobalFetch(() => upstreamOk(FAKE))
    try {
      const desc = await loaderOf()
      const body = { model: DISPLAY, stream: false, messages: [{ role: "user", content: "ping" }] }
      const res = await desc.fetch(target, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      assert.equal(res.status, 200)
      assert.equal(s.calls[0].url, MESSAGES_URL)
      assert.equal(sentJson(s.calls[0]).model, SLOT)
      assert.equal(sentHeaders(s.calls[0]).get("anthropic-version"), "2023-06-01")
    } finally {
      s.restore()
    }
  }
})

test("tool schemas are normalized recursively before sending", async () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "bash",
        parameters: {
          additionalProperties: false,
          properties: {
            opts: { properties: { level: { type: "integer" } } },
            list: { type: "array", items: { properties: { x: { type: "string" } } } },
          },
          required: ["opts"],
        },
      },
    },
    { type: "function", function: { name: "typed", parameters: { type: "object", properties: {} } } },
  ]
  const s = stubGlobalFetch(() => upstreamOk(SLOT))
  try {
    const req = requestFor(DISPLAY, false, { tools })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = sentJson(s.calls[0])
    // Bridged slot: OpenAI function tools are converted to Anthropic tools (name/description/input_schema).
    assert.equal(sent.tools[0].name, "bash")
    assert.equal(sent.tools[0].input_schema.type, "object")
    assert.equal(sent.tools[0].input_schema.properties.opts.type, "object")
    assert.equal(sent.tools[0].input_schema.properties.list.items.type, "object")
    assert.deepEqual(sent.tools[1], { name: "typed", input_schema: { type: "object", properties: {} } })
    assert.equal(sent.tools[0].function, undefined, "OpenAI function wrapper is not sent upstream")
    assert.equal(tools[0].function.parameters.type, undefined, "caller body not mutated")
  } finally {
    s.restore()
  }
})

test("image parts (bare base64, Anthropic base64, data URI) are normalized before sending", async () => {
  const s = stubGlobalFetch(() => upstreamOk(SLOT))
  try {
    const body = {
      model: DISPLAY,
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: PNG_BASE64 } },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
            { type: "image_url", image_url: { url: PNG_DATA_URI } },
            { type: "text", text: "describe" },
          ],
        },
      ],
    }
    const res = await (await loaderOf()).fetch(CHAT_URL, requestWithBody(body).init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    const sent = sentJson(s.calls[0])
    assert.equal(sent.model, SLOT)
    // All three OpenAI image spellings normalize to one data URI and become an Anthropic base64 image block.
    const expectedImage = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } }
    assert.deepEqual(sent.messages[0].content[0], expectedImage)
    assert.deepEqual(sent.messages[0].content[1], expectedImage)
    assert.deepEqual(sent.messages[0].content[2], expectedImage)
    assert.deepEqual(sent.messages[0].content[3], { type: "text", text: "describe" })
  } finally {
    s.restore()
  }
})

test("invalid image input returns local 400 invalid_image and never fetches upstream", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    const req = requestWithBody({
      model: DISPLAY,
      messages: [{ role: "user", content: [{ type: "image", source: { type: "unknown" } }] }],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 400)
    const out = await res.json()
    assert.equal(out.error.type, "upstream_error")
    assert.equal(out.error.code, "invalid_image")
    assert.match(out.error.message, /图片输入无效/)
    assert.match(out.error.message, /静默丢图/)
    assert.equal(s.calls.length, 0)
    assert.equal(uskeyMock.__state().mintCalls.length, 0)
  } finally {
    s.restore()
  }
})

test("unavailable model is rejected locally before any image download or fetch", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch or download images")
  })
  try {
    const req = requestWithBody({
      model: "kimi-k2.5",
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://93.184.216.34/a.png" } }] },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, "model_unavailable")
    assert.equal(s.calls.length, 0)
    assert.equal(uskeyMock.__state().mintCalls.length, 0)
  } finally {
    s.restore()
  }
})

test("remote image URL is downloaded without auth headers and sent as data URI; content-length removed", async () => {
  const imageUrl = "https://93.184.216.34/a.png"
  const s = stubGlobalFetch((url) => {
    if (url === imageUrl) {
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })
    }
    return upstreamOk(SLOT)
  })
  try {
    const body = {
      model: DISPLAY,
      stream: false,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: imageUrl } }] }],
    }
    const originalBody = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(originalBody.length) },
      body: originalBody,
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    assert.equal(s.calls[0].url, imageUrl)
    assert.equal(s.calls[0].init.headers, undefined)
    assert.equal(s.calls[0].init.redirect, "error")
    assert.equal(s.calls[1].url, MESSAGES_URL)
    const sent = sentJson(s.calls[1])
    assert.equal(sent.model, SLOT)
    // Downloaded bytes are embedded as an Anthropic base64 image block.
    assert.deepEqual(sent.messages[0].content[0], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    })
    const headers = new Headers(s.calls[1].init.headers)
    assert.equal(headers.get("content-length"), null)
    assert.equal(headers.get("content-encoding"), null)
  } finally {
    s.restore()
  }
})

test("headers merge case-insensitively, keeps caller headers, and never duplicates User-Agent", async () => {
  const headerShapes = () => [
    { "content-type": "application/json", "user-agent": "magpie/0.1.4342", "x-custom": "keep", "content-length": "999", "content-encoding": "gzip", authorization: "Bearer caller" },
    { "Content-Type": "application/json", "User-Agent": "magpie/0.1.4342", "X-Custom": "keep", "Content-Length": "999", "Content-Encoding": "gzip", Authorization: "Bearer caller" },
    new Headers({
      "content-type": "application/json",
      "user-agent": "magpie/0.1.4342",
      "x-custom": "keep",
      "content-length": "999",
      "content-encoding": "gzip",
      authorization: "Bearer caller",
    }),
    [
      ["content-type", "application/json"],
      ["user-agent", "magpie/0.1.4342"],
      ["x-custom", "keep"],
      ["content-length", "999"],
      ["content-encoding", "gzip"],
      ["authorization", "Bearer caller"],
    ],
  ]
  for (const headers of headerShapes()) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamOk(SLOT))
    try {
      const req = requestFor(DISPLAY)
      await (await loaderOf()).fetch(req.url, { ...req.init, headers })
      assert.equal(s.calls.length, 1)
      const sent = sentHeaders(s.calls[0])
      assert.equal(sent.get("user-agent"), CLIENT, "UA must be exactly the Marvis agent UA")
      assert.equal(sent.get("content-type"), "application/json")
      assert.equal(sent.get("x-custom"), "keep")
      assert.equal(sent.get("authorization"), "Bearer placeholder")
      assert.equal(sent.get("content-length"), null, "content-length stripped when body payload changed")
      assert.equal(sent.get("content-encoding"), null, "content-encoding stripped when body payload changed")
      assert.equal(sent.get("ual-access-openid"), FAKE_AUTH.metadata.openid)
      const uaKeys = Object.keys(s.calls[0].init.headers).filter((k) => k.toLowerCase() === "user-agent")
      assert.deepEqual(uaKeys, ["User-Agent"])
    } finally {
      s.restore()
    }
  }
})

test("headers merge keeps caller content-length when payload is unchanged", async () => {
  const s = stubGlobalFetch(() => upstreamOk(SLOT))
  try {
    // Non-bridged slot: the payload is forwarded as-is, so the caller's content-length stays valid.
    // (The bridged slot is rewritten to Anthropic shape and must drop content-length instead.)
    const body = { model: HY_SLOT, stream: false, messages: [{ role: "user", content: "ping" }] }
    const raw = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999", "x-custom": "keep" },
      body: raw,
    })
    assert.equal(res.status, 200)
    const sent = sentHeaders(s.calls[0])
    assert.equal(sent.get("content-length"), "999")
    assert.equal(sent.get("x-custom"), "keep")
    assert.equal(sent.get("user-agent"), CLIENT)
  } finally {
    s.restore()
  }
})

// ── unavailable model & error classification ─────────────────────────────

test("unavailable denylist models are blocked locally: 404 model_unavailable, zero fetch/mint", async () => {
  const variants = ["kimi-k2.5", " Kimi-K2.5 ", "\tkimi-k2.5\n"]
  for (const model of variants) {
    for (const stream of [true, false]) {
      uskeyMock.__reset()
      const s = stubGlobalFetch(() => upstreamOk("kimi-k2.5"))
      try {
        const req = requestFor(model, stream)
        const res = await (await loaderOf()).fetch(req.url, req.init)
        assert.equal(res.status, 404, `${JSON.stringify(model)} stream=${stream}`)
        assert.equal(res.headers.get("content-type"), "application/json")
        const out = await res.json()
        assert.equal(out.error.type, "upstream_error")
        assert.equal(out.error.code, "model_unavailable")
        assert.match(out.error.message, /持续不可用/)
        assert.match(out.error.message, /重新选择/)
        assert.match(out.error.message, /真实模型名/)
        assert.match(out.error.message, new RegExp(DISPLAY))
        assert.equal(s.calls.length, 0)
        assert.equal(uskeyMock.__state().mintCalls.length, 0)
      } finally {
        s.restore()
      }
    }
  }
})

test("401 and auth-expired upstream codes map to 401 sign_in_expired", async () => {
  const cases = [
    [401, ""],
    [401, JSON.stringify({ code: 401, msg: "unauthorized" })],
    [400, JSON.stringify({ code: 4100403, msg: "x" })],
    [400, "登录态过期，请重新登录"],
    [400, "未登录"],
  ]
  for (const [status, text] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => new Response(text, { status, headers: { "content-type": "application/json" } }))
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 401, `${status} ${text}`)
      assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
      const out = await res.json()
      assert.equal(out.error.type, "upstream_error")
      assert.equal(out.error.code, "sign_in_expired")
      assert.match(out.error.message, /登录态已过期/)
      assert.equal(s.calls.length, 1)
      assert.equal(uskeyMock.__state().mintCalls.length, 1)
    } finally {
      s.restore()
    }
  }
})

test("risk-control responses map to 503 risk_blocked with hint and original excerpt", async () => {
  const cases = [
    [403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }],
    [403, { msg: "风控拦截" }],
    [500, { code: 4100404 }],
  ]
  for (const [status, payload] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamError(status, payload))
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 503)
      const out = await res.json()
      assert.equal(out.error.code, "risk_blocked")
      assert.match(out.error.message, /设备指纹/)
      assert.match(out.error.message, /出口/)
      assert.match(out.error.message, /换账号没用/)
      assert.match(out.error.message, /原始返回/)
      assert.equal(s.calls.length, 2, "4100404 is retried once with a fresh qimei36 before giving up")
    } finally {
      s.restore()
    }
  }
})

test("risk block honors upstream Retry-After and keeps the device cooldown armed", async () => {
  const s = stubGlobalFetch(() =>
    upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }, { "retry-after": "120" }),
  )
  try {
    const desc = await loaderOf()
    const first = requestFor(DISPLAY)
    const res = await desc.fetch(first.url, first.init)
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("retry-after"), "120", "upstream Retry-After is used when it exceeds the default cooldown")
    assert.equal((await res.json()).error.code, "risk_blocked")

    const second = requestFor(DISPLAY)
    const blocked = await desc.fetch(second.url, second.init)
    assert.equal(blocked.status, 429, "a cooled account answers 429 so the gateway can try another account")
    assert.equal((await blocked.json()).error.code, "risk_blocked")
    const seconds = Number(blocked.headers.get("retry-after"))
    assert.ok(seconds >= 119 && seconds <= 120, `remaining cooldown is reported, got ${seconds}`)
    assert.equal(s.calls.length, 2, "first attempt + one retry; the cooldown blocks any further request")
  } finally {
    s.restore()
  }
})

test("upstream Retry-After above the cap cannot exceed maxRiskCooldownMs", async () => {
  process.env.MARVIS_RISK_COOLDOWN_MS = "1000"
  process.env.MARVIS_RISK_COOLDOWN_MAX_MS = "5000"
  const s = stubGlobalFetch(() =>
    upstreamError(403, { code: 4100404, msg: "请求被风控拦截" }, { "retry-after": "9999" }),
  )
  try {
    const req = requestFor(DISPLAY)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 503)
    assert.equal(res.headers.get("retry-after"), "5", "cooldown is capped")
  } finally {
    delete process.env.MARVIS_RISK_COOLDOWN_MS
    delete process.env.MARVIS_RISK_COOLDOWN_MAX_MS
    s.restore()
  }
})

test("risk cooldown that lands between uskey mint and fetch prevents the upstream call", async () => {
  let checks = 0
  const gate = {
    riskRemaining: () => (++checks < 2 ? 0 : 5000),
    acquire: async () => ({ release: () => {} }),
    noteRisk: () => 5000,
    noteSuccess: () => {},
  }
  const desc = await loaderHook(inputFor(), {}, { requestGate: gate })(async () => FAKE_AUTH)
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    const req = requestFor(DISPLAY)
    const res = await desc.fetch(req.url, req.init)
    assert.equal(res.status, 429)
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /本机风控冷却中/)
    assert.equal(res.headers.get("retry-after"), "5")
    assert.equal(s.calls.length, 0, "no upstream request after the cooldown became active")
    assert.equal(uskeyMock.__state().mintCalls.length, 1, "the uskey was signed before the re-check")
  } finally {
    s.restore()
  }
})

test("RiskCooldownError from acquire maps to 503 with Retry-After and never mints or fetches", async () => {
  const gate = {
    riskRemaining: () => 0,
    acquire: async () => {
      throw new RiskCooldownError(4200)
    },
    noteRisk: () => 0,
    noteSuccess: () => {},
  }
  const desc = await loaderHook(inputFor(), {}, { requestGate: gate })(async () => FAKE_AUTH)
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    const req = requestFor(DISPLAY)
    const res = await desc.fetch(req.url, req.init)
    assert.equal(res.status, 429)
    assert.equal((await res.json()).error.code, "risk_blocked")
    assert.equal(res.headers.get("retry-after"), "5")
    assert.equal(s.calls.length, 0)
    assert.equal(uskeyMock.__state().mintCalls.length, 0)
  } finally {
    s.restore()
  }
})

test("403 fallback retry that hits a risk block returns 503 risk_blocked and arms the cooldown", async () => {
  let n = 0
  const s = stubGlobalFetch((url, init) => {
    void url
    void init
    n += 1
    return n === 1
      ? upstreamError(403, ILLEGAL_403)
      : upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" })
  })
  try {
    const desc = await loaderOf()
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await desc.fetch(req.url, req.init)
    assert.equal(res.status, 503, "the retry's risk block must not be reported as content_filtered")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /已开启/)
    assert.equal(res.headers.get("retry-after"), "60")
    assert.equal(s.calls.length, 2)

    const next = requestFor(DISPLAY)
    const blocked = await desc.fetch(next.url, next.init)
    assert.equal(blocked.status, 429)
    assert.equal((await blocked.json()).error.code, "risk_blocked")
    assert.equal(s.calls.length, 2, "the cooldown from the retry blocks the next request")
  } finally {
    s.restore()
  }
})

test("403 fallback retry that hits auth expiry returns 401 sign_in_expired", async () => {
  let n = 0
  const s = stubGlobalFetch(() => {
    n += 1
    return n === 1 ? upstreamError(403, ILLEGAL_403) : upstreamError(401, { code: 4100403, msg: "登录态过期" })
  })
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.equal((await res.json()).error.code, "sign_in_expired")
    assert.equal(s.calls.length, 2)
  } finally {
    s.restore()
  }
})

test("model-level upstream errors map to 404 model_unavailable", async () => {
  const cases = [
    [404, ""],
    [400, JSON.stringify({ code: 4130001, msg: "invalid request" })],
    [400, JSON.stringify({ error: { message: "无效模型id: xxx" } })],
    [400, JSON.stringify({ code: 4100402 })],
    [400, JSON.stringify({ message: "model does not exist" })],
  ]
  for (const [status, text] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => new Response(text, { status, headers: { "content-type": "application/json" } }))
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 404, `${status} ${text}`)
      const out = await res.json()
      assert.equal(out.error.code, "model_unavailable")
      assert.match(out.error.message, /该模型在当前账号不可用/)
      assert.equal(s.calls.length, 1)
    } finally {
      s.restore()
    }
  }
})

test("403 illegal request maps to content_filtered; no system text means no retry", async () => {
  for (const payload of [ILLEGAL_403, { error: "permission_error" }]) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamError(403, payload))
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 403)
      const out = await res.json()
      assert.equal(out.error.code, "content_filtered")
      assert.match(out.error.message, /QQ 群 451129479/)
      assert.match(out.error.message, /不是密钥或登录问题/)
      assert.equal(s.calls.length, 1, "nothing to rewrite, so no retry")
      assert.equal(uskeyMock.__state().mintCalls.length, 1)
    } finally {
      s.restore()
    }
  }
})

test("429/generic 500/503 and non-filter 403 pass through with status, body and content-type", async () => {
  const cases = [
    [429, "rate limited", "text/plain"],
    [429, "", "text/plain"],
    [500, JSON.stringify({ code: 500, msg: "internal error" }), "application/json"],
    [503, "upstream unavailable", "text/plain"],
    [403, JSON.stringify({ code: 403, msg: "forbidden" }), "application/json"],
  ]
  for (const [status, text, contentType] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => new Response(text, { status, headers: { "content-type": contentType } }))
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, status)
      assert.equal(await res.text(), text)
      assert.equal(res.headers.get("content-type"), contentType)
      assert.equal(s.calls.length, 1)
    } finally {
      s.restore()
    }
  }
})

// ── success response echo & streaming ───────────────────────────────────

test("success JSON rewrites fake label and slot echo, removes content-length, keeps JSON content-type", async () => {
  const cases = [
    [FAKE, DISPLAY],
    [SLOT, DISPLAY],
    [QWEN_SLOT, QWEN_DISPLAY],
  ]
  for (const [served, expected] of cases) {
    uskeyMock.__reset()
    const payload = JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      model: served,
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      usage: { total_tokens: 3 },
    })
    const s = stubGlobalFetch(
      () =>
        new Response(payload, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(payload.length),
            "x-keep": "yes",
          },
        }),
    )
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get("content-type"), "application/json", "JSON response must stay application/json")
      assert.equal(res.headers.get("content-length"), null)
      assert.equal(res.headers.get("x-keep"), "yes")
      const out = await res.json()
      assert.equal(out.model, expected)
      assert.equal(out.choices[0].message.content, "pong")
      assert.deepEqual(out.usage, { total_tokens: 3 })
    } finally {
      s.restore()
    }
  }
})

test("success JSON leaves other model values and body literals untouched", async () => {
  const literal = `槽位名 ${SLOT} 假标签 ${FAKE} 只是正文`
  const payload = JSON.stringify({
    model: "deepseek-v4-1-flash-261017",
    choices: [{ message: { content: literal } }],
  })
  const s = stubGlobalFetch(
    () =>
      new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(payload.length) },
      }),
  )
  try {
    const req = requestFor(DISPLAY)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-length"), null)
    const out = await res.json()
    assert.equal(out.model, "deepseek-v4-1-flash-261017")
    assert.equal(out.choices[0].message.content, literal)
  } finally {
    s.restore()
  }
})

test("success JSON with broken body passes through unchanged", async () => {
  const broken = `{"model":"${FAKE}", "choices":[`
  const s = stubGlobalFetch(
    () =>
      new Response(broken, {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(broken.length) },
      }),
  )
  try {
    const req = requestFor(DISPLAY)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-length"), null)
    assert.equal(await res.text(), broken)
  } finally {
    s.restore()
  }
})

test("success SSE: echo rewritten across chunks, text/plain normalized to event-stream, content-length removed", async () => {
  const chunks = [
    `data: {"id":"1","model":"deepseek-v4-fl`,
    `ash-202605","choices":[{"delta":{"content":"${SLOT}"}}]}\n\n`,
    `data: {"id":"2","model":"deepseek-v4-fl`,
    `ash-202605","choices":[{"delta":{"content":"ng"}}]}\r\n\r\n`,
    "data: [DONE]\n\n",
  ]
  const s = stubGlobalFetch(() => sseResponse(chunks, "text/plain; charset=utf-8", { "content-length": "999" }))
  try {
    const req = requestFor(DISPLAY, true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    assert.equal(res.headers.get("content-length"), null)
    const text = await res.text()
    assert.equal(text.includes(FAKE), false)
    assert.ok(text.includes("[DONE]\n\n"))
    assert.ok(text.includes("\r\n\r\n"))
    const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    assert.equal(dataLines.length, 2)
    const payloads = dataLines.map((line) => JSON.parse(line.slice(6)))
    for (const payload of payloads) assert.equal(payload.model, DISPLAY)
    assert.equal(payloads[0].choices[0].delta.content, SLOT, "content literal untouched")
    assert.equal(payloads[1].choices[0].delta.content, "ng")
  } finally {
    s.restore()
  }
})

test("success SSE with existing event-stream content-type keeps it; cross-slot maps to its own display id", async () => {
  const line = `data: {"model":"${QWEN_SLOT}","choices":[]}\n\n`
  const s = stubGlobalFetch(() => sseResponse([line], "text/event-stream; charset=utf-8", { "content-length": "77" }))
  try {
    const req = requestFor(DISPLAY, true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    assert.equal(res.headers.get("content-length"), null)
    const text = await res.text()
    assert.equal(JSON.parse(text.split("\n")[0].slice(6)).model, QWEN_DISPLAY)
  } finally {
    s.restore()
  }
})

test("success non-SSE/non-JSON responses are returned untouched with original content-type", async () => {
  const cases = [
    ["text/html", `<html><body>model ${FAKE}</body></html>`, false],
    ["text/plain", `data: {"model":"${FAKE}"}\n\n`, false],
  ]
  for (const [contentType, body, stream] of cases) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": contentType, "content-length": String(body.length) },
        }),
    )
    try {
      const req = requestFor(QWEN_DISPLAY, stream)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get("content-type"), contentType)
      assert.equal(res.headers.get("content-length"), String(body.length))
      assert.equal(await res.text(), body)
    } finally {
      s.restore()
    }
  }
})

// ── 403 first-line retry ─────────────────────────────────────────────────

test("403 content filter retries once with fallback first line using a fresh uskey header", async () => {
  const s = stubGlobalFetch(() => upstreamError(403, ILLEGAL_403))
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude.\nExtra line stays." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered")
    assert.equal(s.calls.length, 2, "one original attempt plus one fallback retry")
    assert.equal(uskeyMock.__state().mintCalls.length, 2, "every upstream attempt mints a fresh uskey")
    const first = sentJson(s.calls[0])
    const second = sentJson(s.calls[1])
    assert.equal(first.model, SLOT)
    // Chat system messages are hoisted into the Anthropic top-level `system` field.
    assert.equal(first.system, "You are Claude Code, Anthropic's official CLI for Claude.\nExtra line stays.")
    assert.equal(second.system, `${FALLBACK}\nExtra line stays.`)
    assert.equal(second.model, SLOT)

    const ext1 = extOf(s.calls[0].init.headers)
    const ext2 = extOf(s.calls[1].init.headers)
    const h1 = sentHeaders(s.calls[0])
    const h2 = sentHeaders(s.calls[1])
    assert.equal(ext1.uskey, "test-ticket-1")
    assert.equal(ext2.uskey, "test-ticket-2")
    assert.notEqual(ext1.nonce, ext2.nonce)
    assert.notEqual(h1.get("Marvis-Conversation-ID"), h2.get("Marvis-Conversation-ID"))
    assert.notEqual(h1.get("Marvis-Response-ID"), h2.get("Marvis-Response-ID"))
    assert.equal(h1.get("Ual-Access-Openid"), FAKE_AUTH.metadata.openid)
    assert.equal(h2.get("Ual-Access-Openid"), FAKE_AUTH.metadata.openid)
    assert.ok(uskeyMock.__state().mintCalls[0].includes(`model=${SLOT}&nonce=`))
    assert.ok(uskeyMock.__state().mintCalls[1].includes(`model=${SLOT}&nonce=`))
  } finally {
    s.restore()
  }
})

test("403 retry success returns rewritten 200 response to the host", async () => {
  let n = 0
  const s = stubGlobalFetch(() => {
    n += 1
    return n === 1 ? upstreamError(403, ILLEGAL_403) : upstreamOk(FAKE)
  })
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude, my buddy." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    assert.equal(uskeyMock.__state().mintCalls.length, 2)
    const out = await res.json()
    assert.equal(out.model, DISPLAY)
    assert.equal(out.choices[0].message.content, "pong")
    assert.equal(sentJson(s.calls[1]).system, FALLBACK)
  } finally {
    s.restore()
  }
})

test("403 retry is skipped when the first line is already the configured fallback", async () => {
  const s = stubGlobalFetch(() => upstreamError(403, ILLEGAL_403))
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: FALLBACK },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered")
    assert.equal(s.calls.length, 1)
    assert.equal(uskeyMock.__state().mintCalls.length, 1)
  } finally {
    s.restore()
  }
})

test("403 retry is disabled when first_line_fallback is off", async () => {
  const s = stubGlobalFetch(() => upstreamError(403, ILLEGAL_403))
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code.\nSecond line stays." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf({}, { first_line_fallback: false })).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered")
    assert.equal(s.calls.length, 1)
    assert.equal(sentJson(s.calls[0]).system, "You are Claude Code.\nSecond line stays.")
  } finally {
    s.restore()
  }
})

test("403 retry also rewrites responses instructions, Anthropic system string and system blocks", async () => {
  const shapes = [
    {
      body: {
        model: DISPLAY,
        stream: false,
        instructions: "You are Codex, based on GPT-5.\nSecond line stays.",
        input: "ping",
      },
      read: (sent) => sent.system,
      expected: `${FALLBACK}\nSecond line stays.`,
    },
    {
      body: {
        model: DISPLAY,
        stream: false,
        system: "You are Claude Code.\nSecond line stays.",
        messages: [{ role: "user", content: "ping" }],
      },
      read: (sent) => sent.system,
      expected: `${FALLBACK}\nSecond line stays.`,
    },
    {
      body: {
        model: DISPLAY,
        stream: false,
        system: [
          { type: "text", text: "You are Claude Code.\nSecond line stays.", cache_control: { type: "ephemeral" } },
          { type: "text", text: "A second block stays put." },
        ],
        messages: [{ role: "user", content: "ping" }],
      },
      read: (sent) => sent.system[0].text,
      expected: `${FALLBACK}\nSecond line stays.`,
    },
  ]
  for (const shape of shapes) {
    uskeyMock.__reset()
    let n = 0
    const s = stubGlobalFetch(() => {
      n += 1
      return n === 1 ? upstreamError(403, ILLEGAL_403) : upstreamOk(FAKE)
    })
    try {
      const req = requestWithBody(shape.body)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 200, JSON.stringify(shape.body.instructions ?? shape.body.system))
      assert.equal(s.calls.length, 2)
      assert.equal(uskeyMock.__state().mintCalls.length, 2)
      const retried = sentJson(s.calls[1])
      assert.equal(shape.read(retried), shape.expected)
      if (Array.isArray(shape.body.system)) {
        assert.deepEqual(retried.system[0].cache_control, { type: "ephemeral" })
        assert.equal(retried.system[1].text, "A second block stays put.")
      }
    } finally {
      s.restore()
    }
  }
})

test("403 retry failure (second 403 or 500) returns content_filtered, never the retry error", async () => {
  for (const second of [() => upstreamError(403, ILLEGAL_403), () => upstreamError(500, { msg: "boom" })]) {
    uskeyMock.__reset()
    let n = 0
    const s = stubGlobalFetch(() => {
      n += 1
      return n === 1 ? upstreamError(403, ILLEGAL_403) : second()
    })
    try {
      const req = requestFor(DISPLAY, false, {
        messages: [
          { role: "system", content: "You are Claude Code." },
          { role: "user", content: "ping" },
        ],
      })
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 403)
      assert.equal((await res.json()).error.code, "content_filtered")
      assert.equal(s.calls.length, 2)
      assert.equal(uskeyMock.__state().mintCalls.length, 2)
    } finally {
      s.restore()
    }
  }
})

test("403 retry whose header mint becomes unavailable still returns content_filtered without a second fetch", async () => {
  let n = 0
  const s = stubGlobalFetch(() => {
    n += 1
    uskeyMock.__state().available = false
    uskeyMock.__state().errorOnAvailable = "beacon missing"
    return upstreamError(403, ILLEGAL_403)
  })
  try {
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "ping" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered")
    assert.equal(s.calls.length, 1, "retry never reached fetch")
    assert.equal(uskeyMock.__state().mintCalls.length, 1)
  } finally {
    s.restore()
  }
})

// ── first_line_always & option reading ───────────────────────────────────

test("first_line_always rewrites system before the first attempt for all three shapes", async () => {
  const shapes = [
    {
      body: {
        model: DISPLAY,
        stream: false,
        messages: [
          { role: "system", content: "You are Claude Code.\nSecond line stays." },
          { role: "user", content: "ping" },
        ],
      },
      check: (sent) => assert.equal(sent.system, `${CUSTOM}\nSecond line stays.`),
    },
    {
      body: {
        model: DISPLAY,
        stream: false,
        instructions: "You are Codex.\nSecond line stays.",
        input: "ping",
      },
      check: (sent) => assert.equal(sent.system, `${CUSTOM}\nSecond line stays.`),
    },
    {
      body: {
        model: DISPLAY,
        stream: false,
        system: "You are Claude Code.\nSecond line stays.",
        messages: [{ role: "user", content: "ping" }],
      },
      check: (sent) => assert.equal(sent.system, `${CUSTOM}\nSecond line stays.`),
    },
    {
      body: {
        model: DISPLAY,
        stream: false,
        system: [
          { type: "text", text: "You are Claude Code.\nSecond line stays.", cache_control: { type: "ephemeral" } },
          { type: "text", text: "A second block stays put." },
        ],
        messages: [{ role: "user", content: "ping" }],
      },
      check: (sent) => {
        assert.equal(sent.system[0].text, `${CUSTOM}\nSecond line stays.`)
        assert.deepEqual(sent.system[0].cache_control, { type: "ephemeral" })
        assert.equal(sent.system[1].text, "A second block stays put.")
      },
    },
  ]
  for (const shape of shapes) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamOk(SLOT))
    try {
      const req = requestWithBody(shape.body)
      const res = await (
        await loaderOf({ "提示词首行替换": CUSTOM }, { first_line_always: true })
      ).fetch(req.url, req.init)
      assert.equal(res.status, 200)
      assert.equal(s.calls.length, 1, "always mode rewrites before sending, no 403 probe")
      assert.equal(uskeyMock.__state().mintCalls.length, 1)
      const sent = sentJson(s.calls[0])
      assert.equal(sent.model, SLOT)
      shape.check(sent)
    } finally {
      s.restore()
    }
  }
})

test("first_line_always accepts JSON string options and falls back to built-in text when blank", async () => {
  for (const [options, expected] of [
    [JSON.stringify({ firstLine: { text: CUSTOM } }), CUSTOM],
    [{ firstLine: { text: "   " } }, FALLBACK],
    [{ firstLine: { text: 42 } }, FALLBACK],
  ]) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamOk(SLOT))
    try {
      const req = requestFor(DISPLAY, false, {
        messages: [
          { role: "system", content: "You are Claude Code.\nSecond line stays." },
          { role: "user", content: "ping" },
        ],
      })
      const res = await (await loaderOf(options, { first_line_always: true })).fetch(req.url, req.init)
      assert.equal(res.status, 200)
      assert.equal(sentJson(s.calls[0]).system, `${expected}\nSecond line stays.`)
    } finally {
      s.restore()
    }
  }
})

test("option switches and text are re-read on every request", async () => {
  let s = stubGlobalFetch(() => upstreamError(403, ILLEGAL_403))
  try {
    const switches = { first_line_fallback: true, first_line_always: false }
    const desc = await loaderOf({ firstLine: { text: CUSTOM } }, switches)
    const req = requestFor(DISPLAY, false, {
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "ping" },
      ],
    })
    const res1 = await desc.fetch(req.url, req.init)
    assert.equal(res1.status, 403)
    assert.equal(s.calls.length, 2, "blocked mode retries once")
    assert.equal(sentJson(s.calls[1]).system, CUSTOM)

    s.restore()
    uskeyMock.__reset()
    switches.first_line_fallback = false
    switches.first_line_always = true
    s = stubGlobalFetch(() => upstreamOk(SLOT))
    const res2 = await desc.fetch(req.url, req.init)
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 1, "always mode rewrites on first attempt and does not retry")
    assert.equal(sentJson(s.calls[0]).system, CUSTOM)
  } finally {
    s.restore()
  }
})

// ── header / network failures ────────────────────────────────────────────

test("header construction failure maps to 503 header_unavailable without fetching", async () => {
  const cases = [
    [{ available: false, errorOnAvailable: "原生资产缺失：beacon_sdk.dll" }, "原生资产缺失：beacon_sdk.dll", 0],
    [{ mintFail: true, errorOnMint: "签票返回空" }, "签票返回空", 1],
  ]
  for (const [state, detail, expectedMintCalls] of cases) {
    uskeyMock.__reset(state)
    const s = stubGlobalFetch(() => {
      throw new Error("must not fetch")
    })
    try {
      const req = requestFor(DISPLAY)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 503)
      const out = await res.json()
      assert.equal(out.error.type, "upstream_error")
      assert.equal(out.error.code, "header_unavailable")
      assert.match(out.error.message, /请求头构造失败/)
      assert.ok(out.error.message.includes(detail), out.error.message)
      assert.equal(s.calls.length, 0, "no upstream fetch when headers cannot be signed")
      assert.equal(uskeyMock.__state().mintCalls.length, expectedMintCalls)
    } finally {
      s.restore()
    }
  }
})

test("upstream network failure maps to 503 upstream_unreachable", async () => {
  const s = stubGlobalFetch(() => Promise.reject(new TypeError("fetch failed")))
  try {
    const req = requestFor(DISPLAY)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 503)
    const out = await res.json()
    assert.equal(out.error.code, "upstream_unreachable")
    assert.match(out.error.message, /连不上 Marvis 网关/)
    assert.match(out.error.message, /fetch failed/)
    assert.equal(s.calls.length, 1)
    assert.equal(uskeyMock.__state().mintCalls.length, 1)
  } finally {
    s.restore()
  }
})

// ── streaming slot lifetime ──────────────────────────────────────────────

test("a successful answer keeps its account slot until the body is read", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, maxInFlight: 1 })
  let calls = 0
  let firstBody = null
  const s = stubGlobalFetch((url, init) => {
    calls += 1
    if (calls === 1) {
      // A response still streaming from upstream: it holds the account's only slot until it ends.
      const stream = new ReadableStream({
        start(controller) {
          firstBody = controller
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } })
    }
    return new Response("second", { status: 200, headers: { "content-type": "text/plain" } })
  })
  try {
    const desc = await loaderHook(inputFor(), {}, { requestGate: gate })(async () => FAKE_AUTH)
    const r1 = requestFor(QWEN_DISPLAY)
    const first = await desc.fetch(r1.url, r1.init)
    assert.equal(first.status, 200)
    assert.equal(gate.inFlight(), 1, "the slot is held while the answer is still streaming")

    const r2 = requestFor(QWEN_DISPLAY)
    let secondDone = false
    const second = desc.fetch(r2.url, r2.init).then((res) => {
      secondDone = true
      return res
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondDone, false, "a second request waits for the streaming one to end")
    assert.equal(calls, 1)

    const encoder = new TextEncoder()
    firstBody.enqueue(encoder.encode("hello"))
    firstBody.close()
    assert.equal(await first.text(), "hello")
    const res2 = await second
    assert.equal(res2.status, 200)
    assert.equal(calls, 2)
    await res2.text()
    assert.equal(gate.inFlight(), 0)
  } finally {
    s.restore()
  }
})

// ── Anthropic /v1/messages bridge (bridged slot) ─────────────────────────

function anthropicMessageJson(overrides = {}) {
  return JSON.stringify({
    id: "msg_contract_1",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "text", text: "OK" },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 3 },
    ...overrides,
  })
}

function anthropicSseText() {
  return [
    "event: message_start",
    `data: {"type":"message_start","message":{"id":"msg_contract_sse","type":"message","role":"assistant","model":"${SLOT}","content":[],"stop_reason":null,"usage":{"input_tokens":165,"output_tokens":0}}}`,
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"O"}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"K"}}',
    "",
    "event: content_block_stop",
    'data: {"type":"content_block_stop","index":0}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_c1","name":"get_weather","input":{}}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"Shanghai\\"}"}}',
    "",
    "event: content_block_stop",
    'data: {"type":"content_block_stop","index":1}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":16}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    "",
  ].join("\n")
}

test("bridged slot: upstream receives /v1/messages with Anthropic body and anthropic-version header", async () => {
  const s = stubGlobalFetch(() => upstreamOk(SLOT))
  try {
    const req = requestFor(DISPLAY, false, {
      tools: [{ type: "function", function: { name: "get_weather", description: "w", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
      tool_choice: "auto",
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const call = s.calls[0]
    assert.equal(call.url, MESSAGES_URL)
    const headers = sentHeaders(call)
    assert.equal(headers.get("anthropic-version"), "2023-06-01")
    assert.equal(headers.get("user-agent"), CLIENT)
    assert.ok(headers.get("Ual-Access-MarvisExt"))
    const sent = sentJson(call)
    assert.equal(sent.model, SLOT)
    assert.equal(sent.max_tokens, 8192, "Anthropic requires max_tokens")
    assert.equal(sent.messages.length, 1)
    assert.equal(sent.messages[0].role, "user")
    assert.deepEqual(sent.messages[0].content, [{ type: "text", text: "ping" }])
    assert.equal(sent.tools[0].name, "get_weather")
    assert.equal(sent.tools[0].input_schema.type, "object")
    assert.deepEqual(sent.tool_choice, { type: "auto" })
    assert.equal(sent.stream, undefined, "non-stream requests omit stream")
  } finally {
    s.restore()
  }
})

test("bridged slot: non-stream Anthropic JSON (content-type text/plain) is returned as OpenAI chat.completion JSON", async () => {
  const s = stubGlobalFetch(() => new Response(anthropicMessageJson(), { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "marvis-actual-model": SLOT } }))
  try {
    const req = requestFor(DISPLAY)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.object, "chat.completion")
    assert.equal(out.model, DISPLAY, "slot echo rewritten to the display model")
    assert.equal(out.choices[0].message.role, "assistant")
    assert.equal(out.choices[0].message.content, "OK")
    assert.equal(out.choices[0].message.reasoning_content, "hmm")
    assert.equal(out.choices[0].finish_reason, "stop")
    assert.deepEqual(out.usage, { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 })
  } finally {
    s.restore()
  }
})

test("bridged slot: Anthropic JSON with tool_use becomes OpenAI tool_calls", async () => {
  const body = anthropicMessageJson({
    content: [
      { type: "thinking", thinking: "" },
      { type: "tool_use", id: "toolu_x", name: "get_weather", input: { city: "Shanghai" } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 20, output_tokens: 9 },
  })
  const s = stubGlobalFetch(() => new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }))
  try {
    const req = requestFor(DISPLAY, false, { messages: [{ role: "user", content: "weather?" }], tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }] })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.equal(out.choices[0].message.content, null)
    assert.equal(out.choices[0].message.tool_calls[0].id, "toolu_x")
    assert.equal(out.choices[0].message.tool_calls[0].type, "function")
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "get_weather")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { city: "Shanghai" })
  } finally {
    s.restore()
  }
})

test("bridged slot: Anthropic SSE (text/event-stream) is converted to OpenAI SSE chunks with display model", async () => {
  const s = stubGlobalFetch(() => new Response(anthropicSseText(), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "marvis-actual-model": SLOT } }))
  try {
    const req = requestFor(DISPLAY, true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    const text = await res.text()
    assert.ok(text.includes("data: [DONE]"))
    const payloads = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
      .map((line) => JSON.parse(line.slice(6)))
    assert.ok(payloads.length >= 4)
    for (const payload of payloads) assert.equal(payload.model, DISPLAY)
    const content = payloads.map((p) => p.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(content, "OK")
    const toolStart = payloads.find((p) => p.choices?.[0]?.delta?.tool_calls?.[0]?.id === "toolu_c1")
    assert.ok(toolStart, "tool_use start is emitted as an OpenAI tool_call delta")
    assert.equal(toolStart.choices[0].delta.tool_calls[0].function.name, "get_weather")
    const args = payloads.map((p) => p.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? "").join("")
    assert.deepEqual(JSON.parse(args), { city: "Shanghai" })
    const final = payloads[payloads.length - 1]
    assert.equal(final.choices[0].finish_reason, "tool_calls")
    assert.deepEqual(final.usage, { prompt_tokens: 165, completion_tokens: 16, total_tokens: 181 })
  } finally {
    s.restore()
  }
})

// ── upstream RPC 5104002 fallback ────────────────────────────────────────

const RPC_500 = { code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错" }

function openAiChunksOf(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)))
}

function rpcFallbackRequest() {
  return requestFor(DISPLAY, true, {
    max_tokens: 512,
    messages: [
      { role: "system", content: "SYSTEM-KEEP\nsecond line" },
      { role: "user", content: "ping" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "look up weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
  })
}

test("bridged stream request on upstream 5104002 retries once without stream and synthesizes SSE from the real JSON answer", async () => {
  const anthropicJson = JSON.stringify({
    id: "msg_rpc_ok",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [
      { type: "thinking", thinking: "real reasoning" },
      { type: "text", text: "real answer" },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 4 },
  })
  const s = stubGlobalFetch(() => {
    if (s.calls.length === 1) return upstreamError(500, RPC_500)
    return new Response(anthropicJson, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } })
  })
  try {
    const req = rpcFallbackRequest()
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    assert.equal(s.calls.length, 2, "one stream attempt plus one non-stream fallback")
    const first = sentJson(s.calls[0])
    const second = sentJson(s.calls[1])
    assert.equal(first.stream, true)
    assert.ok(!("stream" in second), "the fallback removes stream entirely")
    assert.equal(second.system, first.system, "system prompt is untouched")
    assert.deepEqual(second.tools, first.tools, "tools are untouched")
    assert.deepEqual(second.messages, first.messages)
    assert.equal(second.max_tokens, first.max_tokens)
    assert.equal(s.calls[0].url, MESSAGES_URL)
    assert.equal(s.calls[1].url, MESSAGES_URL)
    assert.equal(sentHeaders(s.calls[1]).get("anthropic-version"), "2023-06-01")
    const text = await res.text()
    assert.ok(text.includes("data: [DONE]"))
    const chunks = openAiChunksOf(text)
    assert.ok(chunks.length >= 4)
    for (const chunk of chunks) {
      assert.equal(chunk.object, "chat.completion.chunk")
      assert.equal(chunk.model, DISPLAY, "synthesized chunks echo the public model id")
    }
    assert.equal(chunks[0].choices[0].delta.role, "assistant")
    assert.equal(chunks.map((c) => c.choices[0].delta.content ?? "").join(""), "real answer")
    assert.equal(chunks.map((c) => c.choices[0].delta.reasoning_content ?? "").join(""), "real reasoning")
    const final = chunks[chunks.length - 1]
    assert.equal(final.choices[0].finish_reason, "stop")
    assert.deepEqual(final.usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 })
  } finally {
    s.restore()
  }
})

test("bridged stream fallback keeps real tool calls and finish_reason when the non-stream answer is tool_use", async () => {
  const anthropicJson = JSON.stringify({
    id: "msg_rpc_tool",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [{ type: "tool_use", id: "toolu_rpc", name: "get_weather", input: { city: "Shanghai" } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 20, output_tokens: 9 },
  })
  const s = stubGlobalFetch(() => {
    if (s.calls.length === 1) return upstreamError(500, RPC_500)
    return new Response(anthropicJson, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
  })
  try {
    const req = rpcFallbackRequest()
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const chunks = openAiChunksOf(await res.text())
    const toolStart = chunks.find((c) => c.choices[0].delta.tool_calls?.[0]?.id === "toolu_rpc")
    assert.ok(toolStart, "tool call is delivered as an OpenAI tool_calls delta")
    assert.equal(toolStart.choices[0].delta.tool_calls[0].function.name, "get_weather")
    assert.deepEqual(JSON.parse(toolStart.choices[0].delta.tool_calls[0].function.arguments), { city: "Shanghai" })
    assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, "tool_calls")
    assert.ok(!chunks.some((c) => c.choices[0].delta.content), "no invented text for a tool-only answer")
  } finally {
    s.restore()
  }
})

test("bridged stream request: a failed non-stream fallback keeps the retry status and raw body as readable upstream_rpc", async () => {
  const gate = createRequestGate({ minIntervalMs: 0 })
  const retryBody = JSON.stringify({ code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错", trace: "retry-2" })
  const s = stubGlobalFetch(() => {
    if (s.calls.length === 1) return upstreamError(500, { ...RPC_500, trace: "first" })
    return new Response(retryBody, { status: 503, headers: { "content-type": "application/json" } })
  })
  try {
    const desc = await loaderHook(inputFor(), {}, { requestGate: gate })(async () => FAKE_AUTH)
    const req = requestFor(DISPLAY, true)
    const res = await desc.fetch(req.url, req.init)
    assert.equal(res.status, 503, "the failed fallback's own status is preserved")
    assert.equal(res.headers.get("content-type"), "application/json")
    const out = await res.json()
    assert.equal(out.error.code, "upstream_rpc")
    assert.ok(out.error.message.includes(retryBody), "the retry's original body is kept in the readable error")
    assert.equal(s.calls.length, 2, "only one degraded retry, never a third plugin attempt")
    assert.ok(!("stream" in sentJson(s.calls[1])))
    assert.equal(gate.riskRemaining(), 0, "5104002 never arms the risk cooldown")
    assert.equal(gate.snapshot().riskStreak, 0)
  } finally {
    s.restore()
  }
})

test("upstream 5104002 without a bridged streaming request maps to readable upstream_rpc without retrying", async () => {
  for (const [model, stream] of [[HY_DISPLAY, true], [DISPLAY, false]]) {
    uskeyMock.__reset()
    const s = stubGlobalFetch(() => upstreamError(500, RPC_500))
    try {
      const req = requestFor(model, stream)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 500)
      assert.equal(res.headers.get("content-type"), "application/json")
      const out = await res.json()
      assert.equal(out.error.code, "upstream_rpc")
      assert.match(out.error.message, /5104002/)
      assert.ok(out.error.message.includes(JSON.stringify(RPC_500)))
      assert.equal(s.calls.length, 1, `${model} stream=${stream} is not degraded`)
    } finally {
      s.restore()
    }
  }
})

test("host retries of the same stream body go straight to non-stream after the first 5104002 (no retry storm)", async () => {
  const gate = createRequestGate({ minIntervalMs: 0 })
  const s = stubGlobalFetch(() => upstreamError(500, RPC_500))
  try {
    const desc = await loaderHook(inputFor(), {}, { requestGate: gate })(async () => FAKE_AUTH)
    const req = requestFor(DISPLAY, true)
    const first = await desc.fetch(req.url, req.init)
    assert.equal(first.status, 500)
    assert.equal((await first.json()).error.code, "upstream_rpc")
    assert.equal(s.calls.length, 2, "first host try: stream + one non-stream fallback")
    assert.equal(sentJson(s.calls[0]).stream, true)
    assert.ok(!("stream" in sentJson(s.calls[1])))
    const second = await desc.fetch(req.url, req.init)
    assert.equal(second.status, 500)
    assert.equal((await second.json()).error.code, "upstream_rpc")
    assert.equal(s.calls.length, 3, "the host's next try makes one non-stream call, not another two")
    assert.ok(!("stream" in sentJson(s.calls[2])), "remembered body skips the failing stream lane")
    assert.equal(gate.riskRemaining(), 0)
  } finally {
    s.restore()
  }
})
