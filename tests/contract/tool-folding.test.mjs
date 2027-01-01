// Loader contract for tool folding: direct chat-completions and legacy Anthropic bridge.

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
const WRAPPER = "marvis_call_tool"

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

function foldCompletion(callA = true, callB = false) {
  const calls = []
  if (callA) {
    calls.push({
      id: "call_a",
      type: "function",
      function: { name: WRAPPER, arguments: '{"name":"read_file","arguments":{"path":"a.txt"}}' },
    })
  }
  if (callB) {
    calls.push({
      id: "call_b",
      type: "function",
      function: { name: WRAPPER, arguments: '{"name":"web_search","arguments":{"query":"x"}}' },
    })
  }
  return {
    id: "chatcmpl-folded",
    object: "chat.completion",
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: calls }, finish_reason: "tool_calls" }],
  }
}

test("direct request folds >2 tools, wraps history and restores the non-stream response", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return jsonResponse(foldCompletion())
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
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.tools[0].function.name, WRAPPER)
    assert.match(sent.tools[0].function.description, /read_file/)
    assert.match(sent.tools[0].function.description, /web_search/)
    assert.match(sent.tools[0].function.description, /run_shell/)
    assert.match(sent.tools[0].function.description, /"path":\{"type":"string"\}/)
    assert.equal(sent.messages[0].role, "system", "official system template is prepended")
    assert.match(sent.messages[0].content, /^# 角色定位/)
    const assistant = sent.messages.find((m) => m.role === "assistant")
    assert.equal(assistant.tool_calls[0].id, "old_1")
    assert.equal(assistant.tool_calls[0].function.name, WRAPPER)
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), {
      name: "read_file",
      arguments: { path: "old.txt" },
    })
    assert.equal(sent.messages.find((m) => m.role === "tool").tool_call_id, "old_1")

    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.id, "call_a")
    assert.equal(call.function.name, "read_file")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
  } finally {
    s.restore()
  }
})

test("requests with exactly two tools pass through unchanged in request and response", async () => {
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return jsonResponse(foldCompletion())
  })
  try {
    const body = requestBody({
      tools: [READ, SEARCH],
      messages: [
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
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].init.body)
    assert.deepEqual(sent.tools, [READ, SEARCH])
    assert.equal(sent.messages[0].role, "system")
    assert.match(sent.messages[0].content, /^# 角色定位/)
    assert.deepEqual(sent.messages.slice(1), body.messages)
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, WRAPPER)
  } finally {
    s.restore()
  }
})

test("direct streaming request restores folded tool calls from SSE", async () => {
  const sse = [
    {
      id: "chatcmpl-stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    },
    {
      id: "chatcmpl-stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [{ index: 0, delta: { content: "calling tool" }, finish_reason: null }],
    },
    {
      id: "chatcmpl-stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_a",
                type: "function",
                function: { name: WRAPPER, arguments: '{"name":"read_' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: 'file","arguments":{"path":"a.txt"}}' } }] },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-stream",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
  ]
    .map((frame) => "data: " + JSON.stringify(frame) + "\n\n")
    .join("") + "data: [DONE]\n\n"

  const s = stubGlobalFetch((_url, init) => {
    const sent = JSON.parse(init.body)
    assert.equal(sent.stream, true)
    assert.equal(sent.tools.length, 1)
    return sseResponse([sse.slice(0, 19), sse.slice(19, 151), sse.slice(151)], "text/plain; charset=utf-8")
  })
  try {
    const res = await post(requestBody({ stream: true }))
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    const text = await res.text()
    assert.equal(text.includes(WRAPPER), false)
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
    assert.equal(calls[0].id, "call_a")
    assert.equal(calls[0].function.name, "read_file")
    assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: "a.txt" })
    const finish = frames.find((f) => f.choices?.[0]?.finish_reason)
    assert.equal(finish.choices[0].finish_reason, "tool_calls")
    assert.deepEqual(finish.usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })
  } finally {
    s.restore()
  }
})

test("legacy /v1/messages bridge folds Anthropic tools, wraps history and restores converted tool_use", async () => {
  process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "1"
  const calls = []
  const s = stubGlobalFetch((url, init) => {
    calls.push({ url, init })
    return jsonResponse({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "deepseek-v4-flash-official",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: WRAPPER,
          input: { name: "read_file", arguments: { path: "a.txt" } },
        },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 3, output_tokens: 2 },
    })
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
      ],
    })
    const res = await post(body)
    assert.equal(res.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, MESSAGES_URL)
    const sent = JSON.parse(calls[0].init.body)
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.tools[0].name, WRAPPER)
    assert.equal(sent.tools[0].input_schema.type, "object")
    assert.match(sent.tools[0].description, /read_file/)
    const assistantUse = sent.messages.find((m) => m.role === "assistant").content.find((b) => b.type === "tool_use")
    assert.equal(assistantUse.name, WRAPPER)
    assert.deepEqual(assistantUse.input, { name: "read_file", arguments: { path: "old.txt" } })
    assert.ok(sent.messages.some((m) => m.content.some((b) => b.type === "tool_result" && b.tool_use_id === "old_1")))

    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.function.name, "read_file")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
  } finally {
    s.restore()
    process.env.MARVIS_LEGACY_MESSAGES_BRIDGE = "0"
  }
})
