// Loader contract for the text bridge (2027-01-02): tools are dropped from the wire and
// described as text; the reply's tool-call blocks are restored into standard tool_calls.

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
const { loaderHook } = await import("../../src/magpie/loader.mjs")
const { BASE, BASE_V1 } = await import("../../src/marvis/catalog.mjs")
const { FAKE_AUTH, stubGlobalFetch, jsonResponse, sseResponse } = await import("../fixtures/helpers.mjs")

const CHAT_URL = `${BASE}/v1/chat/completions`
const MESSAGES_URL = `${BASE}/v1/messages`
const DISPLAY = "deepseek-v4.1-flash-1214"

// Built by concatenation so the tool-call tag never appears literally in this file.
const TC_OPEN = "<tool_" + "call>"
const TC_CLOSE = "</tool_" + "call>"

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

async function post(body, url = CHAT_URL) {
  const desc = await loaderHook({}, {})(async () => FAKE_AUTH)
  assert.equal(desc.baseURL, BASE_V1)
  return desc.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function replyWithBlocks(blocks) {
  const content = blocks.map((b) => TC_OPEN + JSON.stringify(b) + TC_CLOSE).join("\n")
  return jsonResponse({
    id: "chatcmpl-bridged",
    object: "chat.completion",
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  })
}

test("direct request drops tools, folds protocol + system into a leading user message and restores calls", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return replyWithBlocks([{ name: "read_file", arguments: { path: "a.txt" } }])
  })
  try {
    const body = requestBody({
      messages: [
        { role: "system", content: "You are Codex." },
        { role: "user", content: "read a.txt" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "old_1", type: "function", function: { name: "read_file", arguments: '{"path":"old.txt"}' } },
          ],
        },
        { role: "tool", tool_call_id: "old_1", content: "old contents" },
        { role: "user", content: "ping again" },
      ],
    })
    const res = await post(body)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(calls[0].url, CHAT_URL)
    const sent = JSON.parse(calls[0].init.body)
    assert.equal(sent.tools, undefined, "the tools field is removed from the wire request")
    assert.equal(sent.tool_choice, undefined)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, "Hello")
    const intro = sent.messages[1]
    assert.equal(intro.role, "user")
    assert.match(intro.content, /Tools \(text bridge\)/)
    assert.match(intro.content, /read_file/)
    assert.match(intro.content, /web_search/)
    assert.match(intro.content, /run_shell/)
    assert.match(intro.content, /"path":\{"type":"string"\}/)
    assert.match(intro.content, /You are Codex\./)
    assert.ok(sent.messages.some((m) => m.role === "user" && m.content === "read a.txt"))
    assert.ok(sent.messages.some((m) => typeof m.content === "string" && m.content.includes("<tool_result>old contents</tool_result>")))
    assert.equal(sent.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls)), false)
    assert.ok(sent.messages.some((m) => m.role === "assistant" && m.content.includes(TC_OPEN)))

    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.type, "function")
    assert.equal(call.function.name, "read_file")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.equal(out.choices[0].message.content, null)
  } finally {
    s.restore()
  }
})

test("even a single tool is bridged as text (no tools field on the wire)", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return jsonResponse({ model: "deepseek-v4-flash-official", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
  })
  try {
    const res = await post(requestBody({ tools: [READ] }))
    assert.equal(res.status, 200)
    const sent = JSON.parse(calls[0].init.body)
    assert.equal(sent.tools, undefined)
    assert.equal(sent.messages[0].content, "Hello")
    assert.match(sent.messages[1].content, /read_file/)
    const out = await res.json()
    assert.equal(out.choices[0].message.content, "ok")
  } finally {
    s.restore()
  }
})

test("direct streaming request restores bridged tool calls from SSE text", async () => {
  const block = TC_OPEN + JSON.stringify({ name: "read_file", arguments: { path: "a.txt" } }) + TC_CLOSE
  const framesIn = [
    { delta: { role: "assistant", content: "" }, finish_reason: null },
    { delta: { content: "calling tool " }, finish_reason: null },
    { delta: { content: block.slice(0, 12) }, finish_reason: null },
    { delta: { content: block.slice(12) }, finish_reason: null },
    { delta: {}, finish_reason: "stop" },
  ].map((c) => ({
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, ...c }],
  }))
  const sse = framesIn.map((f) => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n"

  const s = stubGlobalFetch((_url, init) => {
    const sent = JSON.parse(init.body)
    assert.equal(sent.stream, true)
    assert.equal(sent.tools, undefined)
    assert.equal(sent.messages[0].content, "Hello")
    return sseResponse([sse.slice(0, 19), sse.slice(19, 151), sse.slice(151)], "text/plain; charset=utf-8")
  })
  try {
    const res = await post(requestBody({ stream: true }))
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    const text = await res.text()
    assert.match(text, /\[DONE\]/)
    const frames = text
      .split(/\r?\n\r?\n/)
      .flatMap((block) =>
        block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .filter((data) => data && data !== "[DONE]")
          .map((data) => JSON.parse(data)),
      )
    const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(content, "calling tool")
    const calls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].function.name, "read_file")
    assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: "a.txt" })
    const finish = frames.find((f) => f.choices?.[0]?.finish_reason)
    assert.equal(finish.choices[0].finish_reason, "tool_calls")
  } finally {
    s.restore()
  }
})

test("legacy /v1/messages bridge is untouched by the text bridge", async () => {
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
    const body = requestBody({
      tools: [],
      messages: [
        { role: "system", content: "You are Codex." },
        { role: "user", content: "hi" },
      ],
    })
    const res = await post(body)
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
