// Wire protocol: signing, bus info, MarvisExt and llmHeaders with an offline uskey double.

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { createHash } from "node:crypto"

import { ACCESS_KEY, BASE, BROWSER_UA, BUSINESS_ID, CLIENT } from "../../src/marvis/catalog.mjs"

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

const mock = await import("../fixtures/mock-uskey.mjs")
const protocol = await import("../../src/marvis/protocol.mjs")
const {
  clientBusInfo,
  marvisExt,
  llmHeaders,
  ualSignature,
  businessHeaders,
  CHAT_URL,
} = protocol

beforeEach(() => {
  mock.__reset()
})

const ACCT = Object.freeze({
  openid: "0123456789abcdef0123456789abcdef",
  accessToken: "mv_test_offline_only",
  guid: "guid_test_0000000000000000000000",
  loginType: "2",
})

test("CHAT_URL sits under the model gateway base", () => {
  assert.equal(CHAT_URL, `${BASE}/v1/chat/completions`)
})

test("clientBusInfo has exact field order with defaults", () => {
  assert.equal(
    clientBusInfo({ nonce: "n1", openid: "oid1" }),
    "marvisAgentTag=main&marvisConversationID=&marvisResponseID=&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=oid1",
  )
  assert.equal(
    clientBusInfo({
      agentTag: "custom",
      conversationId: "conv_x",
      responseId: "resp_y",
      scene: "scene_z",
      model: "hy3-preview-agent-real",
      nonce: "n2",
      openid: "oid2",
    }),
    "marvisAgentTag=custom&marvisConversationID=conv_x&marvisResponseID=resp_y&marvisScene=scene_z&model=hy3-preview-agent-real&nonce=n2&originOpenID=oid2",
  )
})

test("clientBusInfo fills empty strings with defaults and generates distinct nonces", () => {
  const a = clientBusInfo({ agentTag: "", scene: "", model: "", nonce: "", openid: "" })
  const b = clientBusInfo({})
  assert.match(a, /^marvisAgentTag=main&marvisConversationID=&marvisResponseID=&marvisScene=agent_chat&model=main-auto&nonce=[0-9a-f-]{36}&originOpenID=$/)
  const nonceA = /nonce=([^&]+)/.exec(a)[1]
  const nonceB = /nonce=([^&]+)/.exec(b)[1]
  assert.notEqual(nonceA, nonceB)
})

test("marvisExt compact JSON has the new-protocol key order and fixed values", () => {
  const ext = marvisExt({ guid: "g1", clientVersion: "9.9.9" }, { uskey: "ticket-1", nonce: "nonce-1" })
  assert.equal(
    ext,
    '{"qimei36":"","osVersion":"Windows-10-10.0.26200","guid":"g1","uskey":"ticket-1","nonce":"nonce-1","reqScene":0,"taskType":"user","clientVersion":"9.9.9","clientPlatform":"Windows","clientPlatformVersion":"1.60.3800.108","isIoa":false}',
  )
  assert.equal(JSON.parse(ext).qimei36, "")
})

test("marvisExt defaults: empty guid, default clientVersion, local uskey and generated nonce", () => {
  const ext = JSON.parse(marvisExt({}))
  assert.deepEqual(Object.keys(ext), [
    "qimei36",
    "osVersion",
    "guid",
    "uskey",
    "nonce",
    "reqScene",
    "taskType",
    "clientVersion",
    "clientPlatform",
    "clientPlatformVersion",
    "isIoa",
  ])
  assert.equal(ext.guid, "")
  assert.equal(ext.clientVersion, "1.60.3800.870")
  assert.equal(ext.clientPlatform, "Windows")
  assert.equal(ext.clientPlatformVersion, "1.60.3800.108")
  assert.equal(ext.reqScene, 0)
  assert.equal(ext.taskType, "user")
  assert.equal(ext.isIoa, false)
  assert.equal(typeof ext.nonce, "string")
  assert.ok(ext.uskey.length > 0)
  assert.match(ext.uskey, /^[A-Za-z0-9+/]+=*$/)
  const second = JSON.parse(marvisExt({}))
  assert.notEqual(second.nonce, ext.nonce)
})

test("ualSignature is md5(query + timestamp + accessKey + nonce)", () => {
  const expected = createHash("md5").update("{}" + "1700000000" + ACCESS_KEY + "4321").digest("hex")
  assert.equal(ualSignature("{}", "1700000000", "4321"), expected)
  assert.match(ualSignature("query", "1", "2"), /^[0-9a-f]{32}$/)
})

test("businessHeaders builds /v3/* signed headers", () => {
  const h = businessHeaders(ACCT, { query: '{"a":1}', method: "POST" })
  assert.equal(h.Accept, "*/*")
  assert.equal(h["Content-Type"], "application/json; charset=utf-8")
  assert.equal(h["User-Agent"], BROWSER_UA)
  assert.equal(h["Ual-Access-Businessid"], BUSINESS_ID)
  assert.match(h["Ual-Access-Timestamp"], /^\d+$/)
  assert.match(h["Ual-Access-Nonce"], /^\d{4}$/)
  assert.equal(
    h["Ual-Access-Signature"],
    createHash("md5")
      .update('{"a":1}' + h["Ual-Access-Timestamp"] + ACCESS_KEY + h["Ual-Access-Nonce"])
      .digest("hex"),
  )
  assert.equal(h["Ual-Access-Guid"], ACCT.guid)
  assert.equal(h["Ual-Access-Access-Token"], ACCT.accessToken)
  assert.equal(h["Ual-Access-Login-Type"], "2")
  assert.equal(h["Ual-Access-Openid"], ACCT.openid)
  assert.equal(h["Ual-Access-MarvisExt"], undefined)
  const lowerNames = Object.keys(h).map((name) => name.toLowerCase())
  assert.equal(new Set(lowerNames).size, lowerNames.length, "no duplicate header names differing only by case")
})

test("businessHeaders defaults loginType to 1 and guid to empty string", () => {
  const h = businessHeaders({ openid: "o", accessToken: "t" }, { query: "{}" })
  assert.equal(h["Ual-Access-Login-Type"], "1")
  assert.equal(h["Ual-Access-Guid"], "")
  assert.equal(h["Ual-Access-Signature"], ualSignature("{}", h["Ual-Access-Timestamp"], h["Ual-Access-Nonce"]))
})

test("llmHeaders mints a fresh uskey ticket and returns the full model gateway header set", async () => {
  const headers = await llmHeaders(ACCT, {
    scene: "agent_chat",
    agentTag: "main",
    model: "hy3-preview-agent-real",
    conversationId: "conv_fixed",
    responseId: "resp_fixed",
  })
  assert.equal(mock.__state().mintCalls.length, 1)
  assert.equal(mock.__state().pingCalls, 1)
  const bus = mock.__state().mintCalls[0]
  assert.match(
    bus,
    /^marvisAgentTag=main&marvisConversationID=conv_fixed&marvisResponseID=resp_fixed&marvisScene=agent_chat&model=hy3-preview-agent-real&nonce=[0-9a-f-]{36}&originOpenID=0123456789abcdef0123456789abcdef$/,
  )
  const busNonce = /nonce=([^&]+)/.exec(bus)[1]

  assert.equal(headers.Accept, "application/json")
  assert.equal(headers["Content-Type"], "application/json")
  assert.equal(headers["User-Agent"], CLIENT)
  assert.equal(headers["X-Stainless-Lang"], "python")
  assert.equal(headers["X-Stainless-Package-Version"], "2.32.0")
  assert.equal(headers["X-Stainless-OS"], "Windows")
  assert.equal(headers["X-Stainless-Arch"], "other:amd64")
  assert.equal(headers["X-Stainless-Runtime"], "CPython")
  assert.equal(headers["X-Stainless-Runtime-Version"], "3.11.9")
  assert.equal(headers["X-Stainless-Async"], "async:asyncio")
  assert.equal(headers["X-Stainless-Retry-Count"], "0")
  assert.equal(headers.Authorization, "Bearer placeholder")
  assert.equal(headers["Ual-Access-Openid"], ACCT.openid)
  assert.equal(headers["Ual-Access-Access-Token"], ACCT.accessToken)
  assert.equal(headers["Ual-Access-Login-Type"], "6")
  assert.equal(headers["Ual-Access-Guid"], ACCT.guid)
  assert.equal(headers["Ual-Access-Requestid"], "resp_fixed")
  assert.equal(headers["Marvis-AgentTag"], "main")
  assert.equal(headers["Marvis-Conversation-ID"], "conv_fixed")
  assert.equal(headers["Marvis-Response-ID"], "resp_fixed")
  assert.equal(headers["Marvis-Scene"], "agent_chat")
  assert.equal(headers["Marvis-Protocol-Version"], "1000")
  assert.equal(headers["X-Device-GUID"], ACCT.guid)
  assert.equal(headers["Ual-Access-Signature"], undefined, "model gateway must not carry /v3 signature headers")

  const ext = JSON.parse(headers["Ual-Access-MarvisExt"])
  assert.equal(ext.uskey, "test-ticket-1")
  assert.equal(ext.nonce, busNonce)
  assert.equal(ext.guid, ACCT.guid)
  assert.equal(ext.clientVersion, "1.60.3800.870")
  assert.equal(ext.clientPlatform, "Windows")
  assert.equal(ext.clientPlatformVersion, "1.60.3800.108")
  assert.equal(ext.reqScene, 0)
  assert.equal(ext.taskType, "user")
  assert.equal(ext.isIoa, false)
  assert.equal(ext.qimei36, "")
})

test("llmHeaders generates conv_/resp_ ids, default scene/model, and a new uskey per call", async () => {
  const first = await llmHeaders(ACCT)
  const second = await llmHeaders(ACCT)
  assert.equal(mock.__state().mintCalls.length, 2)
  assert.match(first["Marvis-Conversation-ID"], /^conv_[0-9a-f]{32}$/)
  assert.match(first["Marvis-Response-ID"], /^resp_[0-9a-f]{32}$/)
  assert.notEqual(first["Marvis-Conversation-ID"], second["Marvis-Conversation-ID"])
  assert.notEqual(first["Marvis-Response-ID"], second["Marvis-Response-ID"])
  assert.equal(first["Marvis-AgentTag"], "main")
  assert.equal(first["Marvis-Scene"], "agent_chat")
  assert.equal(mock.__state().mintCalls[0].includes("model=main-auto"), true)
  const ext1 = JSON.parse(first["Ual-Access-MarvisExt"])
  const ext2 = JSON.parse(second["Ual-Access-MarvisExt"])
  assert.equal(ext1.uskey, "test-ticket-1")
  assert.equal(ext2.uskey, "test-ticket-2", "each call mints a fresh ticket")
  assert.notEqual(ext1.nonce, ext2.nonce)
  assert.match(mock.__state().mintCalls[0], new RegExp(`nonce=${ext1.nonce}`))
})

test("llmHeaders keeps chat loginType at 6 and guid empty when account omits them", async () => {
  const headers = await llmHeaders({ openid: "oid", accessToken: "tok", guid: undefined })
  assert.equal(headers["Ual-Access-Login-Type"], "6")
  assert.equal(headers["Ual-Access-Guid"], "")
  assert.equal(headers["X-Device-GUID"], "")
  const ext = JSON.parse(headers["Ual-Access-MarvisExt"])
  assert.equal(ext.guid, "")
})

test("llmHeaders throws without falling back to a random uskey when signing is unavailable", async () => {
  mock.__reset({ available: false, errorOnAvailable: "原生资产缺失：beacon_sdk.dll" })
  await assert.rejects(
    () => llmHeaders(ACCT),
    (err) => {
      assert.match(err.message, /无法生成模型请求头/)
      assert.match(err.message, /uskey 签名不可用/)
      assert.match(err.message, /beacon_sdk\.dll/)
      return true
    },
  )
  assert.equal(mock.__state().mintCalls.length, 0, "no mint attempt and no random fallback")
})

test("llmHeaders treats a throwing mintAvailable probe as unavailable", async () => {
  mock.__reset({ throwAvailable: true })
  await assert.rejects(
    () => llmHeaders(ACCT),
    (err) => {
      assert.match(err.message, /无法生成模型请求头/)
      assert.match(err.message, /uskey 签名不可用/)
      assert.match(err.message, /本机签票通道未就绪/)
      return true
    },
  )
  assert.equal(mock.__state().mintCalls.length, 0)
})

test("llmHeaders throws when mintUskey returns an empty ticket (no random fallback)", async () => {
  mock.__reset({ mintFail: true, errorOnMint: "签票返回空" })
  await assert.rejects(
    () => llmHeaders(ACCT),
    (err) => {
      assert.match(err.message, /无法生成模型请求头/)
      assert.match(err.message, /uskey 签名不可用/)
      assert.match(err.message, /签票返回空/)
      return true
    },
  )
  assert.equal(mock.__state().mintCalls.length, 1)
  assert.equal(mock.__state().mintCalls[0].includes("marvisAgentTag=main"), true)
})
