// Unit tests for the OpenAI <-> Anthropic Messages bridge (pure conversions, no network).

import test from "node:test"
import assert from "node:assert/strict"

import {
  ANTHROPIC_VERSION,
  anthropicSseToOpenAi,
  anthropicToOpenAi,
  isAnthropicMessage,
  messagesUrlFor,
  openAiCompletionToSse,
  toAnthropicRequest,
  translateMessagesResponse,
  usesMessagesEndpoint,
} from "../../src/pipeline/anthropic.mjs"

const SLOT = "deepseek-v4.1-flash-official"
const DISPLAY = "deepseek-v4.1-flash-1214"

function bytesToStream(text, chunkSize) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text)
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize))
      controller.close()
    },
  })
}

async function readStream(stream) {
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  let out = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

test("endpoint helpers: only the bridged slot uses /v1/messages", () => {
  assert.equal(usesMessagesEndpoint(SLOT), true)
  assert.equal(usesMessagesEndpoint(DISPLAY), true, "display id is canonicalized")
  assert.equal(usesMessagesEndpoint("hy3-preview-agent-real"), false)
  assert.equal(usesMessagesEndpoint("hunyuan-turbos-vision"), false)
  assert.equal(usesMessagesEndpoint(""), false)
  assert.equal(messagesUrlFor("https://yybadaccess.3g.qq.com/v1/chat/completions"), "https://yybadaccess.3g.qq.com/v1/messages")
  assert.equal(messagesUrlFor("https://yybadaccess.3g.qq.com/v1/responses"), "https://yybadaccess.3g.qq.com/v1/responses")
  assert.equal(ANTHROPIC_VERSION, "2023-06-01")
})

test("toAnthropicRequest: system hoist, tool calls/results, tools and tool_choice", () => {
  const openai = {
    model: SLOT,
    stream: true,
    max_tokens: 256,
    temperature: 1.7,
    stop: ["END"],
    user: "u-1",
    messages: [
      { role: "system", content: "You are Marvis." },
      { role: "developer", content: [{ type: "text", text: "Second system line." }] },
      { role: "user", content: "What is the weather?" },
      {
        role: "assistant",
        content: "Let me check.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Shanghai"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"temp":21}' },
      { role: "user", content: "Thanks" },
    ],
    tools: [
      {
        type: "function",
        function: { name: "get_weather", description: "Weather lookup", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } },
      },
    ],
    tool_choice: { type: "function", function: { name: "get_weather" } },
    parallel_tool_calls: false,
  }
  const out = toAnthropicRequest(openai)
  assert.equal(out.model, SLOT)
  assert.equal(out.max_tokens, 256)
  assert.equal(out.stream, true)
  assert.equal(out.system, "You are Marvis.\n\nSecond system line.")
  assert.equal(out.temperature, 1, "temperature clamped to Anthropic range")
  assert.deepEqual(out.stop_sequences, ["END"])
  assert.deepEqual(out.metadata, { user_id: "u-1" })
  assert.deepEqual(out.tool_choice, { type: "tool", name: "get_weather" })
  assert.equal(out.tools.length, 1)
  assert.equal(out.tools[0].name, "get_weather")
  assert.equal(out.tools[0].input_schema.required[0], "city")
  assert.equal(out.tools[0].function, undefined)

  // messages: user, assistant(text + tool_use), user(tool_result + trailing text merged)
  assert.equal(out.messages.length, 3)
  assert.deepEqual(out.messages[0], { role: "user", content: [{ type: "text", text: "What is the weather?" }] })
  assert.equal(out.messages[1].role, "assistant")
  assert.deepEqual(out.messages[1].content[0], { type: "text", text: "Let me check." })
  assert.deepEqual(out.messages[1].content[1], { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Shanghai" } })
  assert.equal(out.messages[2].role, "user")
  assert.deepEqual(out.messages[2].content[0], { type: "tool_result", tool_use_id: "call_1", content: '{"temp":21}' })
  assert.deepEqual(out.messages[2].content[1], { type: "text", text: "Thanks" })
  // caller body not mutated
  assert.equal(openai.messages[3].content, "Let me check.")
})

test("toAnthropicRequest: default max_tokens, images, tool_result first, responses-style system", () => {
  const a = toAnthropicRequest({ model: SLOT, messages: [{ role: "user", content: "ping" }] })
  assert.equal(a.max_tokens, 8192)
  assert.equal(a.stream, undefined)

  const dataUri = "data:image/png;base64,QUJD"
  const withImage = toAnthropicRequest({
    model: SLOT,
    messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: dataUri } }] }],
  })
  assert.deepEqual(withImage.messages[0].content[1], { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } })

  // A user text message followed by a tool result merges into one user turn with tool_result first.
  const merged = toAnthropicRequest({
    model: SLOT,
    messages: [
      { role: "user", content: "hi" },
      { role: "tool", tool_call_id: "call_9", content: "done" },
    ],
  })
  assert.equal(merged.messages.length, 1)
  assert.equal(merged.messages[0].content[0].type, "tool_result")
  assert.equal(merged.messages[0].content[1].type, "text")

  // Responses-style body and top-level system string/blocks are preserved into Anthropic `system`.
  const responses = toAnthropicRequest({ model: SLOT, instructions: "Be brief.", input: "ping" })
  assert.equal(responses.system, "Be brief.")
  assert.deepEqual(responses.messages[0].content, [{ type: "text", text: "ping" }])
  const blocks = toAnthropicRequest({
    model: SLOT,
    system: [{ type: "text", text: "A", cache_control: { type: "ephemeral" } }, { type: "text", text: "B" }],
    messages: [{ role: "user", content: "ping" }],
  })
  assert.equal(blocks.system.length, 2)
  assert.deepEqual(blocks.system[0].cache_control, { type: "ephemeral" })
})

test("toAnthropicRequest: preserves cache_control on system, tool and message text blocks", () => {
  const cache = { type: "ephemeral" }
  const out = toAnthropicRequest({
    model: SLOT,
    messages: [
      { role: "system", content: [{ type: "text", text: "cached system", cache_control: cache }] },
      { role: "user", content: [{ type: "text", text: "cached user", cache_control: cache }] },
      { role: "assistant", content: [{ type: "text", text: "cached assistant", cache_control: cache }] },
      { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "cached tool", cache_control: cache }] },
    ],
    tools: [
      {
        type: "function",
        cache_control: cache,
        function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
      },
    ],
  })
  assert.deepEqual(out.system, [{ type: "text", text: "cached system", cache_control: cache }])
  assert.deepEqual(out.messages[0].content[0].cache_control, cache)
  assert.deepEqual(out.messages[1].content[0].cache_control, cache)
  assert.deepEqual(out.messages[2].content[0].content[0].cache_control, cache)
  assert.deepEqual(out.tools[0].cache_control, cache)
})

test("anthropicToOpenAi: maps cache read/write tokens into prompt usage details", () => {
  const out = anthropicToOpenAi({
    id: "msg_cache",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [{ type: "text", text: "OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 855, cache_read_input_tokens: 363000, cache_creation_input_tokens: 100, output_tokens: 50 },
  })
  assert.equal(out.usage.prompt_tokens, 363955)
  assert.equal(out.usage.completion_tokens, 50)
  assert.equal(out.usage.total_tokens, 364005)
  assert.deepEqual(out.usage.prompt_tokens_details, { cached_tokens: 363000, cache_write_tokens: 100 })
})

test("anthropicToOpenAi: text, thinking, tool_use, finish_reason and usage", () => {
  const message = {
    id: "msg_123",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "text", text: "Hello " },
      { type: "text", text: "world" },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Shanghai" } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 12, output_tokens: 7 },
  }
  assert.equal(isAnthropicMessage(message), true)
  const out = anthropicToOpenAi(message, { model: SLOT })
  assert.equal(out.object, "chat.completion")
  assert.equal(out.id, "msg_123")
  assert.equal(out.model, SLOT)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.choices[0].message.role, "assistant")
  assert.equal(out.choices[0].message.content, "Hello world")
  assert.equal(out.choices[0].message.reasoning_content, "hmm")
  assert.equal(out.choices[0].message.tool_calls.length, 1)
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { city: "Shanghai" })
  assert.deepEqual(out.usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 })

  const plain = anthropicToOpenAi({ id: "msg_2", type: "message", role: "assistant", model: SLOT, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } })
  assert.equal(plain.choices[0].finish_reason, "stop")
  assert.equal(plain.choices[0].message.content, "OK")
  assert.equal(plain.choices[0].message.tool_calls, undefined)
  assert.equal(plain.choices[0].message.reasoning_content, undefined)

  const length = anthropicToOpenAi({ id: "m", type: "message", role: "assistant", content: [], stop_reason: "max_tokens", usage: { input_tokens: 1, output_tokens: 1 } })
  assert.equal(length.choices[0].finish_reason, "length")

  assert.equal(isAnthropicMessage({ choices: [] }), false)
  assert.equal(isAnthropicMessage(null), false)
})

const SSE_TOOL = [
  "event: message_start",
  'data: {"type":"message_start","message":{"id":"msg_sse","type":"message","role":"assistant","model":"deepseek-v4.1-flash-official","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":165,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":128}}}',
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"The user wants "}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}',
  "",
  "event: content_block_stop",
  'data: {"type":"content_block_stop","index":0}',
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checking."}}',
  "",
  "event: content_block_stop",
  'data: {"type":"content_block_stop","index":1}',
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_01","name":"get_weather","input":{}}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"Shanghai\\"}"}}',
  "",
  "event: content_block_stop",
  'data: {"type":"content_block_stop","index":2}',
  "",
  "event: message_delta",
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":42}}',
  "",
  "event: message_stop",
  'data: {"type":"message_stop"}',
  "",
].join("\n")

function parseSse(text) {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const line = block.split(/\r?\n/).find((l) => l.startsWith("data:")) ?? ""
      const data = line.replace(/^data:\s?/, "")
      return data === "[DONE]" ? "[DONE]" : JSON.parse(data)
    })
}

test("anthropicSseToOpenAi: thinking/text/tool_use deltas become OpenAI chunks and end with [DONE]", async () => {
  // Chunk size 7 splits lines and JSON in awkward places on purpose.
  const out = await readStream(anthropicSseToOpenAi(bytesToStream(SSE_TOOL, 7), { model: SLOT }))
  const events = parseSse(out)
  assert.equal(events[events.length - 1], "[DONE]")
  const chunks = events.slice(0, -1)
  assert.ok(chunks.every((c) => c.object === "chat.completion.chunk"))
  assert.ok(chunks.every((c) => c.model === SLOT))
  assert.equal(chunks[0].choices[0].delta.role, "assistant")
  const reasoning = chunks.map((c) => c.choices[0]?.delta?.reasoning_content ?? "").join("")
  assert.equal(reasoning, "The user wants ")
  const content = chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")
  assert.equal(content, "Checking.")
  const toolStart = chunks.find((c) => c.choices[0]?.delta?.tool_calls?.[0]?.id)
  assert.equal(toolStart.choices[0].delta.tool_calls[0].index, 0)
  assert.equal(toolStart.choices[0].delta.tool_calls[0].function.name, "get_weather")
  const args = chunks.map((c) => c.choices[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? "").join("")
  assert.deepEqual(JSON.parse(args), { city: "Shanghai" })
  const final = chunks[chunks.length - 1]
  assert.equal(final.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(final.usage, {
    prompt_tokens: 293,
    completion_tokens: 42,
    total_tokens: 335,
    prompt_tokens_details: { cached_tokens: 128, cache_write_tokens: 0 },
  })
})

test("anthropicSseToOpenAi: OpenAI-shaped SSE passes through byte-for-byte (CRLF preserved)", async () => {
  const openai = 'data: {"id":"1","model":"x","choices":[{"delta":{"content":"ng"}}]}\r\n\r\ndata: [DONE]\n\n'
  const out = await readStream(anthropicSseToOpenAi(bytesToStream(openai, 5), { model: SLOT }))
  assert.equal(out, openai)
})

test("translateMessagesResponse: text/plain Anthropic JSON becomes OpenAI JSON lazily", async () => {
  const body = JSON.stringify({
    id: "msg_json",
    type: "message",
    role: "assistant",
    model: SLOT,
    content: [{ type: "thinking", thinking: "" }, { type: "text", text: "OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 35, output_tokens: 2 },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "x-trace-id": "t1" } })
  const out = await translateMessagesResponse(res, { model: DISPLAY })
  assert.equal(out.status, 200)
  const json = await out.json()
  assert.equal(json.object, "chat.completion")
  assert.equal(json.model, DISPLAY)
  assert.equal(json.choices[0].message.content, "OK")
  assert.equal(json.choices[0].finish_reason, "stop")
  assert.equal(out.headers.get("x-trace-id"), "t1")
  assert.equal(out.headers.get("content-type"), "application/json; charset=utf-8", "converted JSON advertises JSON so OpenAI clients parse it")
})

test("translateMessagesResponse: OpenAI-shaped JSON is returned untouched", async () => {
  const body = JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", model: "deepseek-v4-flash-202605", choices: [{ index: 0, message: { role: "assistant", content: "pong" } }] })
  const res = new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": String(body.length) } })
  const out = await translateMessagesResponse(res, { model: SLOT })
  assert.equal(await out.text(), body)
  assert.equal(out.headers.get("content-length"), String(body.length))
})

test("translateMessagesResponse: event-stream Anthropic SSE is converted", async () => {
  const res = new Response(bytesToStream(SSE_TOOL, 64), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "content-length": "999" } })
  const out = await translateMessagesResponse(res, { model: SLOT })
  assert.equal(out.headers.get("content-type"), "text/event-stream; charset=utf-8")
  assert.equal(out.headers.get("content-length"), null)
  const events = parseSse(await out.text())
  assert.equal(events[events.length - 1], "[DONE]")
  assert.ok(events.some((c) => c?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "get_weather"))
})

test("openAiCompletionToSse renders a real completion with tool calls, usage and [DONE]", () => {
  const completion = {
    id: "chatcmpl-real",
    object: "chat.completion",
    created: 1700000000,
    model: DISPLAY,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "toolu_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Shanghai"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }
  const frames = openAiCompletionToSse(completion).split(/\r?\n/).filter((line) => line.startsWith("data: "))
  assert.equal(frames[frames.length - 1], "data: [DONE]")
  const chunks = frames.slice(0, -1).map((line) => JSON.parse(line.slice(6)))
  assert.equal(chunks[0].choices[0].delta.role, "assistant")
  assert.equal(chunks[0].model, DISPLAY)
  const call = chunks.find((chunk) => chunk.choices[0].delta.tool_calls)
  assert.equal(call.choices[0].delta.tool_calls[0].function.name, "get_weather")
  assert.equal(call.choices[0].delta.tool_calls[0].function.arguments, '{"city":"Shanghai"}')
  const final = chunks[chunks.length - 1]
  assert.equal(final.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(final.usage, completion.usage)
  assert.ok(!chunks.some((chunk) => chunk.choices[0].delta.content), "no invented text for a tool-call-only answer")
})
