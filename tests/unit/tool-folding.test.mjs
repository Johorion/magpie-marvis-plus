// Tool folding for Marvis' hard limit of two declared tools per request.

import test from "node:test"
import assert from "node:assert/strict"

import {
  MARVIS_CALL_TOOL,
  buildFoldedTool,
  foldRequestTools,
  restoreToolCall,
  restoreToolCallsInCompletion,
  restoreToolCallsResponse,
  restoreToolCallsSseStream,
  wrapHistoricalToolCalls,
} from "../../src/pipeline/tool-folding.mjs"

function tool(name, description, schema) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: schema ?? { type: "object", properties: {} },
    },
  }
}

const READ = tool(
  "read_file",
  "Read a text file",
  { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
)
const SEARCH = tool(
  "web_search",
  "Search the web",
  { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
)
const SHELL = tool("run_shell", "Run a shell command")
const THREE = [READ, SEARCH, SHELL]

function parseSse(text) {
  const frames = []
  let done = false
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
    if (dataLines.length === 0) continue
    const data = dataLines.join("\n")
    if (data === "[DONE]") {
      done = true
      continue
    }
    frames.push(JSON.parse(data))
  }
  return { frames, done }
}

function byteStream(text, step = 5) {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += step) controller.enqueue(bytes.slice(i, i + step))
      controller.close()
    },
  })
}

function sseFrame(payload) {
  return "data: " + JSON.stringify(payload) + "\n\n"
}

function chunk(delta, finishReason = null, extra = {}) {
  return {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  }
}

test("requests with zero, one or two tools pass through untouched", () => {
  for (const tools of [[], [READ], [READ, SEARCH]]) {
    const messages = [
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
      },
    ]
    const body = { model: "m", tools, messages }
    const out = foldRequestTools(body)
    assert.equal(out.folded, false)
    assert.equal(out.json, body)
    assert.equal(out.json.tools, tools)
    assert.equal(out.json.messages, messages)
  }
  const plain = { model: "m", messages: [{ role: "user", content: "hi" }] }
  assert.equal(foldRequestTools(plain).json, plain)
  assert.equal(foldRequestTools(null).json, null)
})

test("three or more tools fold into one marvis_call_tool carrying every name, description and schema", () => {
  const body = { model: "m", tools: THREE, messages: [{ role: "user", content: "hi" }] }
  const out = foldRequestTools(body)
  assert.equal(out.folded, true)
  assert.equal(out.json.tools.length, 1)
  const wrapper = out.json.tools[0]
  assert.equal(wrapper.type, "function")
  assert.equal(wrapper.function.name, MARVIS_CALL_TOOL)
  const description = wrapper.function.description
  assert.match(description, /read_file/)
  assert.match(description, /Read a text file/)
  assert.match(description, /"path":\{"type":"string"\}/)
  assert.match(description, /web_search/)
  assert.match(description, /Search the web/)
  assert.match(description, /"query":\{"type":"string"\}/)
  assert.match(description, /run_shell/)
  assert.match(description, /Run a shell command/)
  assert.match(description, /\{"name":"<real_tool_name>","arguments":\{\.\.\.\}\}/)
  assert.deepEqual(wrapper.function.parameters, {
    type: "object",
    properties: {
      name: {
        type: "string",
        enum: ["read_file", "web_search", "run_shell"],
        description: "The real tool name from the catalog in this function's description.",
      },
      arguments: {
        type: "object",
        description: "Arguments object that satisfies the selected tool's parameters JSON Schema.",
      },
    },
    required: ["name", "arguments"],
    additionalProperties: false,
  })
  assert.equal(body.tools.length, 3, "input is not mutated")
  assert.equal(THREE.length, 3)
})

test("specific tool_choice is redirected to the folded tool and constrained to that real tool", () => {
  const out = foldRequestTools({
    tools: THREE,
    tool_choice: { type: "function", function: { name: "web_search" } },
  })
  assert.equal(out.folded, true)
  assert.deepEqual(out.json.tool_choice, { type: "function", function: { name: MARVIS_CALL_TOOL } })
  assert.deepEqual(out.json.tools[0].function.parameters.properties.name.enum, ["web_search"])
  assert.match(out.json.tools[0].function.description, /requires the underlying tool to be "web_search"/)
  const auto = foldRequestTools({ tools: THREE, tool_choice: "auto" })
  assert.equal(auto.json.tool_choice, "auto")
})

test("historical assistant tool_calls are wrapped into marvis_call_tool without touching ids or results", () => {
  const already = {
    id: "c2",
    type: "function",
    function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"run_shell","arguments":{}}' },
  }
  const malformed = { id: "c3", type: "function", function: { name: "read_file", arguments: "not-json" } }
  const messages = [
    { role: "user", content: "read it" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
        already,
        malformed,
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "contents" },
  ]
  const out = wrapHistoricalToolCalls(messages)
  assert.notEqual(out, messages)
  assert.equal(out[0], messages[0])
  assert.equal(out[2], messages[2])
  const calls = out[1].tool_calls
  assert.equal(calls[0].id, "c1")
  assert.equal(calls[0].function.name, MARVIS_CALL_TOOL)
  assert.deepEqual(JSON.parse(calls[0].function.arguments), {
    name: "read_file",
    arguments: { path: "a.txt" },
  })
  assert.equal(calls[1], already)
  assert.deepEqual(JSON.parse(calls[2].function.arguments), { name: "read_file", arguments: {} })
  assert.equal(messages[1].tool_calls[0].function.name, "read_file", "input not mutated")
  const userOnly = [messages[0]]
  assert.equal(wrapHistoricalToolCalls(userOnly), userOnly)
  assert.equal(wrapHistoricalToolCalls(undefined), undefined)
})

test("non-stream completion restores wrapped calls to real names and JSON object arguments", () => {
  const completion = {
    id: "c",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: MARVIS_CALL_TOOL,
                arguments: '{"name":"read_file","arguments":{"path":"a.txt"}}',
              },
            },
            {
              id: "call_2",
              type: "function",
              function: { name: "web_search", arguments: '{"query":"x"}' },
            },
            {
              id: "call_3",
              type: "function",
              function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"run_shell"}' },
            },
            {
              id: "call_4",
              type: "function",
              function: { name: MARVIS_CALL_TOOL, arguments: "broken-json" },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  }
  const out = restoreToolCallsInCompletion(completion)
  const calls = out.choices[0].message.tool_calls
  assert.equal(calls[0].function.name, "read_file")
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: "a.txt" })
  assert.equal(calls[1], completion.choices[0].message.tool_calls[1])
  assert.equal(calls[2].function.name, "run_shell")
  assert.equal(calls[2].function.arguments, "{}")
  assert.equal(calls[3], completion.choices[0].message.tool_calls[3])
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, MARVIS_CALL_TOOL)
  assert.equal(restoreToolCallsInCompletion({ choices: [] }).choices.length, 0)
  assert.equal(restoreToolCallsInCompletion(null), null)
  assert.equal(restoreToolCall({ id: "x" }).id, "x")
})

test("streaming SSE unwraps folded tool calls, keeps content/usage and handles split UTF-8 bytes", async () => {
  const frames = [
    sseFrame(chunk({ role: "assistant", content: "" })),
    sseFrame(chunk({ content: "hello 你好" })),
    sseFrame(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_a",
            type: "function",
            function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"read_' },
          },
        ],
      }),
    ),
    sseFrame(
      chunk({
        tool_calls: [
          {
            index: 0,
            function: { arguments: 'file","arguments":{"path":"a.txt"}}' },
          },
        ],
      }),
    ),
    sseFrame(
      chunk({
        tool_calls: [
          {
            index: 1,
            id: "call_b",
            type: "function",
            function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"web_search","arguments":{"query":"x"}}' },
          },
        ],
      }),
    ),
    sseFrame(chunk({}, "tool_calls", { usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })),
    "data: [DONE]\n\n",
  ].join("")

  const restored = await new Response(restoreToolCallsSseStream(byteStream(frames))).text()
  const parsed = parseSse(restored)
  assert.equal(parsed.done, true)
  assert.equal(restored.includes(MARVIS_CALL_TOOL), false)

  const content = parsed.frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(content, "hello 你好")
  const calls = parsed.frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  assert.deepEqual(
    calls.map((c) => c.function.name),
    ["read_file", "web_search"],
  )
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: "a.txt" })
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { query: "x" })
  assert.equal(calls[0].id, "call_a")
  assert.equal(calls[1].id, "call_b")
  const finish = parsed.frames.find((f) => f.choices?.[0]?.finish_reason)
  assert.equal(finish.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(finish.usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })
})

test("streaming malformed wrapper arguments stay visible as the wrapper call and stop upgrades to tool_calls", async () => {
  const frames = [
    sseFrame(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_bad",
            type: "function",
            function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"read_file","arguments":' },
          },
        ],
      }),
    ),
    sseFrame(chunk({}, "stop")),
    "data: [DONE]\n\n",
  ].join("")
  const restored = await new Response(restoreToolCallsSseStream(byteStream(frames))).text()
  const parsed = parseSse(restored)
  const calls = parsed.frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, MARVIS_CALL_TOOL)
  assert.equal(calls[0].function.arguments, '{"name":"read_file","arguments":')
  assert.equal(parsed.frames.find((f) => f.choices?.[0]?.finish_reason).choices[0].finish_reason, "tool_calls")
})

test("restoreToolCallsResponse handles JSON responses and leaves already-real calls alone", async () => {
  const wrapped = {
    id: "c",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: MARVIS_CALL_TOOL, arguments: '{"name":"read_file","arguments":{"path":"a.txt"}}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  }
  const res = new Response(JSON.stringify(wrapped), { headers: { "content-type": "application/json" } })
  const out = await restoreToolCallsResponse(res)
  const json = await out.json()
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "read_file")
  assert.deepEqual(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments), { path: "a.txt" })

  const real = {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          tool_calls: [{ id: "c", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  }
  const sameRes = new Response(JSON.stringify(real), { headers: { "content-type": "application/json" } })
  assert.equal(await restoreToolCallsResponse(sameRes), sameRes)
})

test("buildFoldedTool works with Anthropic-shaped tool declarations", () => {
  const wrapper = buildFoldedTool([
    { name: "read_file", description: "Read", input_schema: { type: "object", properties: { p: { type: "string" } } } },
    { name: "web_search", description: "Search", input_schema: { type: "object", properties: {} } },
    { name: "run_shell", description: "Shell", input_schema: { type: "object", properties: {} } },
  ])
  assert.equal(wrapper.function.name, MARVIS_CALL_TOOL)
  assert.deepEqual(wrapper.function.parameters.properties.name.enum, ["read_file", "web_search", "run_shell"])
  assert.match(wrapper.function.description, /read_file/)
})
