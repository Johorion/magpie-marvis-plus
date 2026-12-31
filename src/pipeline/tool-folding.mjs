// Marvis rejects requests that declare more than two tools with HTTP 403/4100406.
// Fold larger tool lists into one proxy function, teach the model how to call it, wrap
// old history tool_calls to match that declaration, and restore real calls on the way back.

export const MARVIS_CALL_TOOL = "marvis_call_tool"
export const MARVIS_MAX_TOOLS = 2

function toolFunction(tool) {
  if (!tool || typeof tool !== "object") return null
  if (tool.function && typeof tool.function === "object") return tool.function
  if (typeof tool.name === "string") return tool
  return null
}

function toolName(tool, index) {
  const fn = toolFunction(tool)
  if (fn && typeof fn.name === "string" && fn.name.trim() !== "") return fn.name.trim()
  if (tool && typeof tool.type === "string" && tool.type.trim() !== "") return tool.type.trim()
  return `tool_${index}`
}

function toolSchema(tool) {
  const fn = toolFunction(tool)
  if (fn && fn.parameters && typeof fn.parameters === "object") return fn.parameters
  if (fn && fn.input_schema && typeof fn.input_schema === "object") return fn.input_schema
  if (tool && tool.parameters && typeof tool.parameters === "object") return tool.parameters
  return { type: "object", properties: {} }
}

function toolDescription(tool) {
  const fn = toolFunction(tool)
  if (fn && typeof fn.description === "string" && fn.description.trim() !== "") return fn.description.trim()
  if (tool && typeof tool.description === "string" && tool.description.trim() !== "") return tool.description.trim()
  return "(no description)"
}

function forcedToolName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object") return null
  const name =
    toolChoice.type === "function" && toolChoice.function && typeof toolChoice.function === "object"
      ? toolChoice.function.name
      : toolChoice.type === "tool"
        ? toolChoice.name
        : null
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null
}

function wrapToolChoice(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object") return toolChoice
  if (toolChoice.type === "function" && toolChoice.function && typeof toolChoice.function === "object") {
    return { ...toolChoice, function: { ...toolChoice.function, name: MARVIS_CALL_TOOL } }
  }
  if (toolChoice.type === "tool" && toolChoice.name) {
    return { ...toolChoice, name: MARVIS_CALL_TOOL }
  }
  return toolChoice
}

export function buildFoldedTool(tools, toolChoice = null) {
  const entries = tools.map((tool, index) => {
    const name = toolName(tool, index)
    const description = toolDescription(tool)
    const schema = toolSchema(tool)
    return `=== ${name} ===\n${description}\nparameters JSON Schema:\n${JSON.stringify(schema)}`
  })
  const names = [...new Set(tools.map((tool, index) => toolName(tool, index)))]
  const forced = forcedToolName(toolChoice)
  const allowedNames = forced && names.includes(forced) ? [forced] : names
  const forcedNote = forced && names.includes(forced) ? `\nThe caller requires the underlying tool to be "${forced}".` : ""
  const description =
    "Tool proxy for Marvis. The upstream API only accepts at most two declared tools, so the " +
    "complete tool catalog is folded into this single function.\n" +
    'Call this function with exactly this JSON object: {"name":"<real_tool_name>","arguments":{...}}\n' +
    "- name: the real tool name from the catalog below.\n" +
    "- arguments: a JSON object matching that tool's parameter schema (use {} when it has no parameters).\n" +
    "- Make one marvis_call_tool call per real tool invocation; do not put the real tool's arguments at the top level.\n" +
    forcedNote +
    `\n\nAVAILABLE TOOLS (${names.length}):\n` +
    entries.join("\n\n")

  const parameters = {
    type: "object",
    properties: {
      name: {
        type: "string",
        enum: allowedNames,
        description: "The real tool name from the catalog in this function's description.",
      },
      arguments: {
        type: "object",
        description: "Arguments object that satisfies the selected tool's parameters JSON Schema.",
      },
    },
    required: ["name", "arguments"],
    additionalProperties: false,
  }

  return {
    type: "function",
    function: {
      name: MARVIS_CALL_TOOL,
      description,
      parameters,
    },
  }
}

function argumentsObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {
      /* fall through to an empty object: tool history arguments must stay a JSON object */
    }
  }
  return {}
}

export function wrapHistoricalToolCalls(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const out = messages.map((message) => {
    if (!message || typeof message !== "object" || message.role !== "assistant") return message
    if (!Array.isArray(message.tool_calls)) return message
    let callsChanged = false
    const toolCalls = message.tool_calls.map((call) => {
      if (!call || typeof call !== "object" || !call.function || typeof call.function !== "object") return call
      const fn = call.function
      if (typeof fn.name !== "string" || fn.name === "" || fn.name === MARVIS_CALL_TOOL) return call
      callsChanged = true
      return {
        ...call,
        function: {
          ...fn,
          name: MARVIS_CALL_TOOL,
          arguments: JSON.stringify({ name: fn.name, arguments: argumentsObject(fn.arguments) }),
        },
      }
    })
    if (!callsChanged) return message
    changed = true
    return { ...message, tool_calls: toolCalls }
  })
  return changed ? out : messages
}

export function foldRequestTools(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { json, folded: false }
  const tools = json.tools
  if (!Array.isArray(tools) || tools.length <= MARVIS_MAX_TOOLS) return { json, folded: false }

  const folded = buildFoldedTool(tools, json.tool_choice)
  let out = { ...json, tools: [folded] }
  if (Array.isArray(json.messages)) {
    const messages = wrapHistoricalToolCalls(json.messages)
    if (messages !== json.messages) out.messages = messages
  }
  if (json.tool_choice !== undefined) {
    const choice = wrapToolChoice(json.tool_choice)
    if (choice !== json.tool_choice) out.tool_choice = choice
  }
  return { json: out, folded: true }
}

function wrapperPayload(value) {
  let parsed = value
  if (typeof value === "string") {
    if (value.trim() === "") return null
    try {
      parsed = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  if (typeof parsed.name !== "string" || parsed.name.trim() === "") return null
  return parsed
}

function realArgumentsString(value) {
  if (value === undefined || value === null) return "{}"
  if (typeof value === "string") {
    if (value.trim() === "") return "{}"
    try {
      const parsed = JSON.parse(value)
      if (parsed !== null && typeof parsed === "object") return JSON.stringify(parsed)
    } catch {
      return JSON.stringify(value)
    }
    return JSON.stringify(value)
  }
  return JSON.stringify(value)
}

export function restoreToolCall(call) {
  if (!call || typeof call !== "object" || !call.function || typeof call.function !== "object") return call
  const fn = call.function
  if (fn.name !== MARVIS_CALL_TOOL) return call
  const payload = wrapperPayload(fn.arguments)
  if (!payload) return call
  return {
    ...call,
    function: {
      ...fn,
      name: payload.name.trim(),
      arguments: realArgumentsString(payload.arguments),
    },
  }
}

export function restoreToolCallsInCompletion(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return json
  let changed = false
  const choices = json.choices.map((choice) => {
    const message = choice && typeof choice === "object" ? choice.message : null
    if (!message || typeof message !== "object" || !Array.isArray(message.tool_calls)) return choice
    let callsChanged = false
    const toolCalls = message.tool_calls.map((call) => {
      const next = restoreToolCall(call)
      if (next !== call) callsChanged = true
      return next
    })
    if (!callsChanged) return choice
    changed = true
    return { ...choice, message: { ...message, tool_calls: toolCalls } }
  })
  return changed ? { ...json, choices } : json
}

function baseFields(chunk) {
  const out = {}
  for (const key of ["id", "object", "created", "model", "system_fingerprint", "service_tier"]) {
    if (chunk[key] !== undefined) out[key] = chunk[key]
  }
  return out
}

function restoredCallChunk(st) {
  const call = restoreToolCall({
    index: st.callIndex,
    ...(st.id ? { id: st.id } : { id: `toolu_${st.callIndex}` }),
    type: st.type || "function",
    function: { name: st.name, arguments: st.arguments },
  })
  return {
    ...st.base,
    object: st.base.object ?? "chat.completion.chunk",
    choices: [{ index: st.choiceIndex, delta: { tool_calls: [call] }, finish_reason: null }],
  }
}

function choiceChunk(chunk, choice, delta, finishReason) {
  return { ...chunk, choices: [{ ...choice, delta, finish_reason: finishReason }] }
}

export function restoreToolCallsSseStream(body) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const active = new Map()
  let buffer = ""

  const flushChoice = (choiceIndex) => {
    const flushed = []
    for (const [key, st] of active) {
      if (st.choiceIndex === choiceIndex) {
        active.delete(key)
        flushed.push(st)
      }
    }
    return flushed
  }

  const flushAll = () => {
    const flushed = []
    for (const [key, st] of active) {
      active.delete(key)
      flushed.push(st)
    }
    return flushed
  }

  const processChunk = (chunk) => {
    if (!chunk || typeof chunk !== "object" || !Array.isArray(chunk.choices)) return [chunk]
    if (chunk.choices.length === 0) return [chunk]

    const out = []
    let anyChanged = false
    for (const choice of chunk.choices) {
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0
      const delta = choice?.delta && typeof choice.delta === "object" ? choice.delta : null
      const finish = choice?.finish_reason ?? null
      const passCalls = []
      let sawToolCalls = false
      let changed = false

      if (delta && Array.isArray(delta.tool_calls)) {
        sawToolCalls = true
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== "object") {
            passCalls.push(tc)
            continue
          }
          const callIndex = Number.isInteger(tc.index) ? tc.index : 0
          const key = `${choiceIndex}:${callIndex}`
          const existing = active.get(key)
          const tcId = typeof tc.id === "string" && tc.id !== "" ? tc.id : null
          const tcType = typeof tc.type === "string" && tc.type !== "" ? tc.type : null
          const fn = tc.function && typeof tc.function === "object" ? tc.function : {}
          const fnName = typeof fn.name === "string" ? fn.name : ""
          const fnFrag = typeof fn.arguments === "string" ? fn.arguments : fn.arguments != null ? String(fn.arguments) : ""

          const st = existing ?? {
            choiceIndex,
            callIndex,
            id: tcId ?? undefined,
            type: tcType ?? "function",
            name: "",
            arguments: "",
            base: baseFields(chunk),
          }
          if (tcId) st.id = tcId
          if (tcType) st.type = tcType
          if (fnName) st.name = fnName
          if (fnFrag) st.arguments += fnFrag

          if (st.name === MARVIS_CALL_TOOL || st.name === "") {
            active.set(key, st)
            changed = true
            continue
          }

          if (existing) active.delete(key)
          if (existing) {
            passCalls.push({
              index: callIndex,
              ...(st.id ? { id: st.id } : {}),
              type: st.type || "function",
              function: { name: st.name, arguments: st.arguments },
            })
          } else {
            passCalls.push(tc)
          }
        }
      }

      const flushed = finish !== null ? flushChoice(choiceIndex) : []
      if (flushed.length > 0) changed = true

      if (!changed && !sawToolCalls) continue
      if (anyChanged === false) anyChanged = true

      const newDelta = delta ? { ...delta } : {}
      if (sawToolCalls) {
        if (passCalls.length > 0) newDelta.tool_calls = passCalls
        else delete newDelta.tool_calls
      }
      for (const st of flushed) out.push(restoredCallChunk(st))

      const hasDelta = Object.keys(newDelta).length > 0
      if (hasDelta || finish !== null) {
        const finishOut = flushed.length > 0 && finish === "stop" ? "tool_calls" : finish
        out.push(choiceChunk(chunk, choice, newDelta, finishOut))
      }
    }

    if (!anyChanged) return [chunk]
    if (out.length === 1 && out[0] === chunk) return [chunk]
    return out
  }

  const handleEvent = (controller, raw, sep) => {
    const ending = sep || "\n\n"
    const lines = raw.split(/\r?\n/)
    const dataLines = []
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
    }
    if (dataLines.length === 0) {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    const payload = dataLines.join("\n")
    if (payload.trim() === "[DONE]") {
      for (const st of flushAll()) controller.enqueue(encoder.encode("data: " + JSON.stringify(restoredCallChunk(st)) + "\n\n"))
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    let json
    try {
      json = JSON.parse(payload)
    } catch {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    const frames = processChunk(json)
    if (frames.length === 1 && frames[0] === json) {
      controller.enqueue(encoder.encode(raw + ending))
      return
    }
    for (const frame of frames) controller.enqueue(encoder.encode("data: " + JSON.stringify(frame) + "\n\n"))
  }

  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
        let match
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const raw = buffer.slice(0, match.index)
          const sep = match[0]
          buffer = buffer.slice(match.index + sep.length)
          handleEvent(controller, raw, sep)
        }
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer) {
          handleEvent(controller, buffer, "")
          buffer = ""
        }
        for (const st of flushAll()) controller.enqueue(encoder.encode("data: " + JSON.stringify(restoredCallChunk(st)) + "\n\n"))
      },
    }),
  )
}

export async function restoreToolCallsResponse(res, { wantsStream = false } = {}) {
  if (!res || !res.body) return res
  const contentType = res.headers.get("content-type") ?? ""
  const looksSse =
    /event-stream/i.test(contentType) ||
    (wantsStream && !/json/i.test(contentType) && (!contentType || /text\/plain/i.test(contentType)))
  if (looksSse) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    if (!/event-stream/i.test(headers.get("content-type") ?? "")) {
      headers.set("content-type", "text/event-stream; charset=utf-8")
    }
    return new Response(restoreToolCallsSseStream(res.body), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return res
  }
  const restored = restoreToolCallsInCompletion(json)
  if (restored === json) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(JSON.stringify(restored), { status: res.status, statusText: res.statusText, headers })
}
