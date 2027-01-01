// Marvis direct chat-completions path: upstream returns 403 {"code":4100406,"msg":"非法请求"}
// for any non-empty system/developer message. The loader must send them as user messages.

process.env.MARVIS_MIN_INTERVAL_MS = "0"
process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "0"

import test from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"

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

const uskeyMock = await import("../fixtures/mock-uskey.mjs")
const { loaderHook } = await import("../../src/magpie/loader.mjs")
const { BASE } = await import("../../src/marvis/catalog.mjs")
const { FAKE_AUTH, stubGlobalFetch, jsonResponse } = await import("../fixtures/helpers.mjs")

const CHAT_URL = `${BASE}/v1/chat/completions`
const DISPLAY = "deepseek-v4.1-flash-1214"

function upstreamOk() {
  return jsonResponse({
    id: "chatcmpl-test",
    object: "chat.completion",
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  })
}

test("system and developer messages are merged into one official-template system message", async () => {
  uskeyMock.__reset()
  const s = stubGlobalFetch(() => upstreamOk())
  try {
    const desc = await loaderHook({}, {})(async () => FAKE_AUTH)
    const res = await desc.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: DISPLAY,
        stream: false,
        messages: [
          { role: "system", content: "You are Codex.\nKeep the second line." },
          { role: "developer", content: "Be brief." },
          { role: "system", content: "" },
          { role: "user", content: "ping" },
        ],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.deepEqual(
      sent.messages.map((m) => m.role),
      ["system", "user"],
    )
    assert.match(sent.messages[0].content, /^# 角色定位/)
    assert.ok(sent.messages[0].content.includes("You are Codex.\nKeep the second line."))
    assert.ok(sent.messages[0].content.includes("Be brief."))
    assert.equal(sent.messages[1].content, "ping")
  } finally {
    s.restore()
  }
})

test("a request with only a user message gets the official system template prepended", async () => {
  uskeyMock.__reset()
  const s = stubGlobalFetch(() => upstreamOk())
  try {
    const desc = await loaderHook({}, {})(async () => FAKE_AUTH)
    const body = {
      model: DISPLAY,
      stream: false,
      messages: [{ role: "user", content: "ping" }],
    }
    const res = await desc.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages.length, 2)
    assert.equal(sent.messages[0].role, "system")
    assert.match(sent.messages[0].content, /^# 角色定位/)
    assert.deepEqual(sent.messages[1], body.messages[0])
  } finally {
    s.restore()
  }
})

test("upstream 403 4100406 after rewriting still maps to content_filtered with an accurate hint", async () => {
  uskeyMock.__reset()
  const s = stubGlobalFetch(() => jsonResponse({ code: 4100406, msg: "非法请求" }, { status: 403 }))
  try {
    const desc = await loaderHook({}, {})(async () => FAKE_AUTH)
    const res = await desc.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: DISPLAY,
        stream: false,
        messages: [
          { role: "system", content: "You are Codex." },
          { role: "user", content: "ping" },
        ],
      }),
    })
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered")
    assert.match(out.error.message, /system\/developer/)
    assert.match(out.error.message, /不是密钥或登录问题/)
    assert.match(out.error.message, /QQ 群 451129479/)
  } finally {
    s.restore()
  }
})
