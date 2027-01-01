// Multi-account behavior: each account keeps its own device identity and errors stay isolated,
// while a device-level risk cooldown pauses every account to avoid retry storms.

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

import { BASE } from "../../src/marvis/catalog.mjs"
import { createRequestGate } from "../../src/marvis/request-gate.mjs"
import { jsonResponse, stubGlobalFetch } from "../fixtures/helpers.mjs"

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

process.env.MARVIS_MIN_INTERVAL_MS = "0"

const uskeyMock = await import("../fixtures/mock-uskey.mjs")
const { loaderHook } = await import("../../src/magpie/loader.mjs")

const CHAT_URL = `${BASE}/v1/chat/completions`
const SLOT = "deepseek-v4-flash-official"
const DISPLAY = "deepseek-v4.1-flash-1214"

function account(n, overrides = {}) {
  return {
    type: "oauth",
    access: `mv_test_token_${n}`,
    refresh: `rt_test_token_${n}`,
    metadata: {
      openid: `openid_${n}`.padEnd(24, "x"),
      guid: String(n).repeat(32).slice(0, 32),
      loginType: n % 2 === 0 ? "2" : "1",
      nickname: `账号${n}`,
    },
    ...overrides,
  }
}

const A = account(1)
const B = account(2)
const C = account(3)

const req = () => ({
  url: CHAT_URL,
  init: {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: DISPLAY, stream: false, messages: [{ role: "user", content: "hi" }] }),
  },
})

beforeEach(() => {
  uskeyMock.__reset({ ticket: "test-ticket" })
})

test("three accounts on one plugin instance keep distinct openid/guid/loginType/url originOpenID", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, riskCooldownMs: 1000 })
  const shared = loaderHook({}, {}, { requestGate: gate })
  const loaders = await Promise.all([A, B, C].map((acct) => shared(async () => acct)))
  const s = stubGlobalFetch(() => jsonResponse({ model: SLOT, choices: [] }))
  try {
    const responses = await Promise.all(
      loaders.map(async (loader) => {
        const r = req()
        return loader.fetch(r.url, r.init)
      }),
    )
    for (const res of responses) {
      assert.equal(res.status, 200)
      assert.equal((await res.json()).model, DISPLAY)
    }
    assert.equal(s.calls.length, 3)
    const sentByOpenid = new Map()
    for (const call of s.calls) {
      const headers = call.init.headers
      sentByOpenid.set(headers["Ual-Access-Openid"], headers)
    }
    for (const acct of [A, B, C]) {
      const h = sentByOpenid.get(acct.metadata.openid)
      assert.ok(h, `missing request for ${acct.metadata.openid}`)
      assert.equal(h["Ual-Access-Guid"], acct.metadata.guid)
      assert.equal(h["Ual-Access-Login-Type"], "6")
      assert.equal(h["Ual-Access-Access-Token"], acct.access)
      const ext = JSON.parse(h["Ual-Access-MarvisExt"])
      assert.equal(ext.guid, acct.metadata.guid)
      assert.match(ext.uskey, /^test-ticket-\d+$/)
    }
    const buses = uskeyMock.__state().mintCalls
    assert.equal(buses.length, 3)
    for (const acct of [A, B, C]) {
      assert.ok(buses.some((bus) => bus.includes(`originOpenID=${acct.metadata.openid}`)), acct.metadata.openid)
    }
    const tickets = new Set([...sentByOpenid.values()].map((h) => JSON.parse(h["Ual-Access-MarvisExt"]).uskey))
    assert.equal(tickets.size, 3, "each request mints a fresh uskey")
  } finally {
    s.restore()
  }
})

test("risk cooldown on one account pauses other accounts without sending upstream requests", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, riskCooldownMs: 40, maxRiskCooldownMs: 200 })
  const shared = loaderHook({}, {}, { requestGate: gate })
  const loadA = await shared(async () => A)
  const loadB = await shared(async () => B)
  let calls = 0
  const s = stubGlobalFetch(() => {
    calls += 1
    if (calls <= 2) {
      return jsonResponse({ code: 4100404, msg: "客户端通用错误:请求被风控拦截" }, { status: 403 })
    }
    return jsonResponse({ model: SLOT, choices: [] })
  })
  try {
    const r1 = req()
    const first = await loadA.fetch(r1.url, r1.init)
    assert.equal(first.status, 503)
    const body1 = await first.json()
    assert.equal(body1.error.code, "risk_blocked")
    assert.match(body1.error.message, /风控冷却/)
    assert.equal(first.headers.get("retry-after"), "1")
    assert.equal(calls, 2, "the risk block is retried once with a fresh qimei36")

    const r2 = req()
    const blocked = await loadB.fetch(r2.url, r2.init)
    assert.equal(blocked.status, 429, "a cooled account answers a rate limit so the gateway fails over")
    const body2 = await blocked.json()
    assert.equal(body2.error.code, "risk_blocked")
    assert.match(body2.error.message, /暂停向 Marvis 发送请求/)
    assert.equal(calls, 2, "another account must not hit upstream during device cooldown")

    await new Promise((resolve) => setTimeout(resolve, 60))
    const r3 = req()
    const recovered = await loadB.fetch(r3.url, r3.init)
    assert.equal(recovered.status, 200)
    assert.equal(calls, 3)
  } finally {
    s.restore()
  }
})

test("one account auth/error failure does not poison another account", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, riskCooldownMs: 1000 })
  const shared = loaderHook({}, {}, { requestGate: gate })
  const loadA = await shared(async () => A)
  const loadB = await shared(async () => B)
  const s = stubGlobalFetch((url, init) => {
    const openid = init.headers["Ual-Access-Openid"]
    if (openid === A.metadata.openid) return jsonResponse({ code: 4100403, msg: "登录态过期" }, { status: 401 })
    return jsonResponse({ model: SLOT, choices: [] })
  })
  try {
    const r1 = req()
    const resA = await loadA.fetch(r1.url, r1.init)
    assert.equal(resA.status, 401)
    assert.equal(resA.headers.get("x-magpie-sign-in"), "expired")
    const r2 = req()
    const resB = await loadB.fetch(r2.url, r2.init)
    assert.equal(resB.status, 200)
  } finally {
    s.restore()
  }
})

test("login authorization creates distinct virtual device guids for different accounts", async () => {
  const { methods } = await import("../../src/magpie/methods.mjs")
  const { stateOfUrl } = await import("../../src/marvis/device.mjs")
  const wx = methods().filter((m) => m.label.includes("微信") && !m.label.includes("粘贴"))
  assert.equal(wx.length, 1)
  const first = await wx[0].authorize()
  const second = await wx[0].authorize()
  const guid1 = stateOfUrl(first.url)
  const guid2 = stateOfUrl(second.url)
  assert.match(guid1, /^[0-9a-f]{32}$/)
  assert.match(guid2, /^[0-9a-f]{32}$/)
  assert.notEqual(guid1, guid2)
})
