// 0.5.0 直通契约：tools / system / messages 原样发给上游。
// 白号（chat tier）走 /v1/chat/completions；其它账号（含还没探过的）走 /v1/messages，
// 请求头与 OpenAI 形状 body 不变，tools 原生。

process.env.MARVIS_MIN_INTERVAL_MS = "0"
process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "0"

import test, { beforeEach } from "node:test"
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
const { loaderHook, trimTooBigMessages, withReducedOutputBudget } = await import("../../src/magpie/loader.mjs")
const { BASE, BASE_V1 } = await import("../../src/marvis/catalog.mjs")
const { FAKE_AUTH, stubGlobalFetch, jsonResponse } = await import("../fixtures/helpers.mjs")

const CHAT_URL = `${BASE}/v1/chat/completions`
const MESSAGES_URL = `${BASE}/v1/messages`
const DISPLAY = "deepseek-v4.1-flash-1214"

beforeEach(() => {
  uskeyMock.__reset()
  process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "0"
})

function tool(name, description, schema) {
  return { type: "function", function: { name, description, parameters: schema } }
}

const READ = tool("read_file", "Read a text file", {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
})
const SEARCH = tool("web_search", "Search the web", {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
})
const SHELL = tool("run_shell", "Run a shell command", { type: "object", properties: {} })

function requestBody(extra = {}) {
  return {
    model: DISPLAY,
    stream: false,
    messages: [{ role: "user", content: "ping" }],
    tools: [READ, SEARCH, SHELL],
    ...extra,
  }
}

async function post(body, url = CHAT_URL, deps = { chatAvailable: () => true }) {
  const desc = await loaderHook({}, {}, deps)(async () => FAKE_AUTH)
  assert.equal(desc.baseURL, BASE_V1)
  return desc.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function nativeToolCompletion() {
  return jsonResponse({
    id: "chatcmpl-native-tool",
    object: "chat.completion",
    model: "deepseek-v4-flash-official",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_a",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  })
}

test("white account: tools and system pass through natively and native tool_calls come back", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return nativeToolCompletion()
  })
  try {
    const body = requestBody({
      messages: [
        { role: "system", content: "You are Codex." },
        { role: "user", content: "read a.txt" },
      ],
    })
    const res = await post(body, CHAT_URL, { chatAvailable: () => true })
    assert.equal(res.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, CHAT_URL)
    const sent = JSON.parse(calls[0].init.body)
    assert.deepEqual(sent.tools, [READ, SEARCH, SHELL], "tools are sent natively, not folded into text")
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, "You are Codex.")
    assert.equal(sent.messages[1].content, "read a.txt")
    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.type, "function")
    assert.equal(call.function.name, "read_file")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
  } finally {
    s.restore()
  }
})

test("non-white account: the request goes to /v1/messages with the same auth headers and OpenAI body (tools intact)", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return nativeToolCompletion()
  })
  try {
    const res = await post(requestBody(), CHAT_URL, { chatAvailable: () => false })
    assert.equal(res.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, MESSAGES_URL, "non-chat accounts use the /v1/messages fallback endpoint")
    const sent = JSON.parse(calls[0].init.body)
    assert.deepEqual(sent.tools, [READ, SEARCH, SHELL])
    assert.equal(sent.stream, false)
    const headers = calls[0].init.headers
    assert.equal(headers["Ual-Access-Login-Type"], "6")
    assert.ok(headers["Ual-Access-Openid"], "OAuth identity headers are kept")
    assert.ok(headers["Ual-Access-MarvisExt"], "MarvisExt is kept")
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "read_file")
  } finally {
    s.restore()
  }
})

test("trimTooBigMessages drops the oldest history and never starts with a tool result", () => {
  const big = "x".repeat(40_000)
  const body = {
    model: "deepseek-v4-flash-official",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: big },
      { role: "assistant", content: big },
      { role: "tool", tool_call_id: "t1", content: "tool out" },
      { role: "user", content: "latest" },
    ],
  }
  const trimmed = trimTooBigMessages(body, 60_000)
  assert.ok(trimmed, "a large body is trimmed")
  assert.equal(trimmed.json.messages[0].role, "system")
  assert.equal(trimmed.json.messages[trimmed.json.messages.length - 1].content, "latest")
  assert.notEqual(trimmed.json.messages[1].role, "tool")
  assert.ok(trimmed.after <= trimmed.before)
  assert.equal(trimTooBigMessages({ messages: [{ role: "user", content: "small" }] }, 60_000), null)
})

test("withReducedOutputBudget halves max_tokens (capped) and returns null when nothing can be lowered", () => {
  const lowered = withReducedOutputBudget({ model: "m", max_tokens: 20000 })
  assert.equal(lowered.max_tokens, 8192)
  const halved = withReducedOutputBudget({ model: "m", max_completion_tokens: 4096 })
  assert.equal(halved.max_completion_tokens, 2048)
  assert.equal(withReducedOutputBudget({ model: "m", max_tokens: 512 }), null)
  assert.equal(withReducedOutputBudget({ model: "m" }), null)
})

test("legacy /v1/messages bridge is untouched by the endpoint routing", async () => {
  process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "1"
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return jsonResponse({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "deepseek-v4-flash-official",
      content: [{ type: "text", text: "hello from legacy" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 2 },
    })
  })
  try {
    const res = await post(
      requestBody({
        tools: [],
        messages: [
          { role: "system", content: "You are Codex." },
          { role: "user", content: "hi" },
        ],
      }),
      CHAT_URL,
      { chatAvailable: () => true },
    )
    assert.equal(res.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, MESSAGES_URL)
    const sent = JSON.parse(calls[0].init.body)
    assert.ok(Array.isArray(sent.messages) && sent.messages.length > 0, "legacy bridge keeps its own message conversion")
    const out = await res.json()
    assert.equal(out.choices[0].message.content, "hello from legacy")
  } finally {
    s.restore()
    process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "0"
  }
})
