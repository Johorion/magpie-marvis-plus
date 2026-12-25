// OpenAI chat-completions <-> Anthropic Messages bridge for the Marvis model gateway.
//
// magpie and its callers still speak OpenAI chat-completions. The plugin's loader intercepts
// those requests; for the slots listed in ANTHROPIC_MESSAGES_SLOTS it forwards them to the
// Marvis Anthropic-style `/v1/messages` endpoint (headers: `anthropic-version`), converts the
// request body and converts the JSON / SSE answer back to OpenAI shapes before the rest of
// the pipeline (model-echo rewrite, SSE normalization) sees it.
//
// Why: Marvis' `/v1/chat/completions` currently rejects the locally minted ticket (504 chars
// from the Python native DLL) with 4100404; `/v1/messages` accepts the same ticket (HTTP 200,
// JSON, SSE and tool calls were verified). See docs in the private research notes.
//
// The conversions here are intentionally dependency-free pure functions so they can be
// unit-tested without network access.

import { ANTHROPIC_MESSAGES_SLOTS, canonicalModelId } from "../marvis/catalog.mjs"

export const ANTHROPIC_VERSION = "2023-06-01"
const DEFAULT_MAX_TOKENS = 8192

/** Whether a canonical slot id should be sent through Marvis `/v1/messages`. */
export function usesMessagesEndpoint(model) {
  const slot = canonicalModelId(String(model ?? ""))
  return ANTHROPIC_MESSAGES_SLOTS.includes(slot)
}

/** Rewrite a chat-completions URL to the matching messages URL; anything else is unchanged. */
export function messagesUrlFor(url) {
  return String(url).replace(/\/chat\/completions(\?[^#]*)?$/, "/messages$1")
}

// ── OpenAI request -> Anthropic request ───────────────────────────────────────

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && (part.type === "text" || part.type === "input_text")) {
        return String(part.text ?? "")
      }
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

function imageBlockFromDataUri(url) {
  const comma = url.indexOf(",")
  if (comma < 0) return null
  const header = url.slice(5, comma)
  const mime = header.split(";")[0] || "image/png"
  const data = url.slice(comma + 1)
  if (!data) return null
  return { type: "image", source: { type: "base64", media_type: mime, data } }
}

function imageBlockFromOpenAi(part) {
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  if (typeof url !== "string" || url === "") return null
  if (/^data:image\//i.test(url)) {
    const block = imageBlockFromDataUri(url)
    if (block) return block
  }
  if (/^https?:\/\//i.test(url)) return { type: "image", source: { type: "url", url } }
  return null
}

/** Convert one content part (OpenAI or already-Anthropic) to an Anthropic content block. */
function contentBlock(part) {
  if (typeof part === "string") return { type: "text", text: part }
  if (!part || typeof part !== "object") return null
  if (part.type === "text" || part.type === "input_text") {
    const block = { type: "text", text: String(part.text ?? "") }
    if (part.cache_control && typeof part.cache_control === "object") block.cache_control = part.cache_control
    return block
  }
  if (part.type === "image_url") {
    const block = imageBlockFromOpenAi(part)
    if (block && part.cache_control && typeof part.cache_control === "object") block.cache_control = part.cache_control
    return block
  }
  if (part.type === "image" && part.source) return part
  if (part.type === "thinking" && typeof part.thinking === "string" && part.signature) {
    return { type: "thinking", thinking: part.thinking, signature: part.signature }
  }
  if (part.type === "tool_use" && part.id && part.name) return part
  if (part.type === "tool_result" && part.tool_use_id) return part
  return null
}

function convertAssistantContent(message) {
  const blocks = []
  const raw = message.content
  if (typeof raw === "string") {
    if (raw !== "") blocks.push({ type: "text", text: raw })
  } else if (Array.isArray(raw)) {
    for (const part of raw) {
      const block = contentBlock(part)
      if (block) blocks.push(block)
    }
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const call of calls) {
    if (!call || typeof call !== "object") continue
    const fn = call.function && typeof call.function === "object" ? call.function : {}
    let input = {}
    const args = fn.arguments
    if (args && typeof args === "object" && !Array.isArray(args)) {
      input = args
    } else if (typeof args === "string" && args.trim() !== "") {
      try {
        const parsed = JSON.parse(args)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed
      } catch {
        /* keep the empty object: Anthropic tool_use.input must be an object */
      }
    }
    blocks.push({
      type: "tool_use",
      id: String(call.id ?? `toolu_${blocks.length}`),
      name: String(fn.name ?? call.name ?? ""),
      input,
    })
  }
  return blocks
}

function toolResultContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  const parts = []
  for (const part of content) {
    if (typeof part === "string") parts.push({ type: "text", text: part })
    else if (part && typeof part === "object" && (part.type === "text" || part.type === "input_text")) {
      const block = { type: "text", text: String(part.text ?? "") }
      if (part.cache_control && typeof part.cache_control === "object") block.cache_control = part.cache_control
      parts.push(block)
    }
  }
  return parts
}

function convertTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue
    if (tool.type === "function" && tool.function && typeof tool.function === "object") {
      const fn = tool.function
      const parameters = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} }
      const converted = { name: String(fn.name ?? ""), input_schema: parameters }
      if (fn.description) converted.description = String(fn.description)
      if (tool.cache_control && typeof tool.cache_control === "object") converted.cache_control = tool.cache_control
      else if (fn.cache_control && typeof fn.cache_control === "object") converted.cache_control = fn.cache_control
      if (converted.name) out.push(converted)
      continue
    }
    // Already Anthropic-shaped (or an Anthropic server tool such as web_search).
    if (tool.input_schema || (tool.type && tool.type !== "function")) {
      if (tool.name || tool.type) out.push(tool)
    }
  }
  return out
}

function convertToolChoice(choice, parallelToolCalls) {
  let out
  if (typeof choice === "string") {
    if (choice === "auto") out = { type: "auto" }
    else if (choice === "none") out = { type: "none" }
    else if (choice === "required" || choice === "any") out = { type: "any" }
  } else if (choice && typeof choice === "object") {
    if (choice.type === "function" && choice.function && typeof choice.function === "object") {
      out = { type: "tool", name: String(choice.function.name ?? "") }
    } else if (choice.type === "tool" && choice.name) {
      out = { type: "tool", name: String(choice.name) }
    } else if (["auto", "any", "none", "tool"].includes(choice.type)) {
      out = { ...choice }
    }
  }
  if (out && parallelToolCalls === false) {
    if (out.type === "auto" || out.type === "any") out = { ...out, disable_parallel_tool_use: true }
  }
  return out
}

/**
 * Convert an OpenAI chat-completions payload into an Anthropic Messages payload.
 * Throws nothing for ordinary payloads; unknown OpenAI-only fields are dropped.
 */
export function toAnthropicRequest(json) {
  const src = json && typeof json === "object" ? json : {}
  const requested = Number(src.max_completion_tokens ?? src.max_tokens ?? DEFAULT_MAX_TOKENS)
  const maxTokens = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_MAX_TOKENS

  const out = { model: String(src.model ?? ""), max_tokens: maxTokens }
  if (src.stream === true) out.stream = true

  const systemBlocks = []
  const messages = []

  const addSystem = (value) => {
    if (typeof value === "string") {
      if (value !== "") systemBlocks.push({ type: "text", text: value })
      return
    }
    if (Array.isArray(value)) {
      for (const block of value) {
        if (typeof block === "string") {
          if (block !== "") systemBlocks.push({ type: "text", text: block })
        } else if (block && typeof block === "object" && (block.type === "text" || block.type === "input_text") && typeof block.text === "string") {
          const converted = { type: "text", text: block.text }
          if (block.cache_control && typeof block.cache_control === "object") converted.cache_control = block.cache_control
          systemBlocks.push(converted)
        }
      }
    }
  }

  const push = (role, content) => {
    if (!Array.isArray(content) || content.length === 0) return
    const prev = messages[messages.length - 1]
    if (prev && prev.role === role) {
      if (role === "user") {
        // Anthropic requires tool_result blocks to precede any other content in the user turn.
        const results = [...prev.content.filter((b) => b.type === "tool_result"), ...content.filter((b) => b.type === "tool_result")]
        const rest = [...prev.content.filter((b) => b.type !== "tool_result"), ...content.filter((b) => b.type !== "tool_result")]
        prev.content = [...results, ...rest]
      } else {
        prev.content = [...prev.content, ...content]
      }
      return
    }
    messages.push({ role, content })
  }

  for (const message of Array.isArray(src.messages) ? src.messages : []) {
    if (!message || typeof message !== "object") continue
    const role = String(message.role ?? "user")
    if (role === "system" || role === "developer") {
      addSystem(message.content)
      continue
    }
    if (role === "tool" || role === "function") {
      const id = String(message.tool_call_id ?? message.name ?? "")
      push("user", [{ type: "tool_result", tool_use_id: id, content: toolResultContent(message.content) }])
      continue
    }
    if (role === "assistant") {
      push("assistant", convertAssistantContent(message))
      continue
    }
    const blocks = []
    if (typeof message.content === "string") {
      if (message.content !== "") blocks.push({ type: "text", text: message.content })
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        const block = contentBlock(part)
        if (block) blocks.push(block)
      }
    } else if (message.content != null) {
      blocks.push({ type: "text", text: String(message.content) })
    }
    push("user", blocks)
  }

  // Non-chat payload shapes: Codex-style `instructions` / `input`, and Anthropic-style
  // top-level `system` (string or blocks with cache_control).
  if (typeof src.instructions === "string") addSystem(src.instructions)
  if (src.system !== undefined) addSystem(src.system)
  if (messages.length === 0 && typeof src.input === "string" && src.input !== "") {
    push("user", [{ type: "text", text: src.input }])
  }

  // Anthropic requires a non-empty messages array.
  if (messages.length === 0) messages.push({ role: "user", content: [{ type: "text", text: "ping" }] })
  out.messages = messages
  if (systemBlocks.some((block) => block.cache_control)) out.system = systemBlocks
  else if (systemBlocks.length > 0) out.system = systemBlocks.map((block) => block.text).join("\n\n")
  if (src.cache_control && typeof src.cache_control === "object") out.cache_control = src.cache_control

  const tools = convertTools(src.tools)
  if (tools.length > 0) out.tools = tools
  const toolChoice = convertToolChoice(src.tool_choice, src.parallel_tool_calls)
  if (toolChoice) out.tool_choice = toolChoice

  if (typeof src.temperature === "number" && Number.isFinite(src.temperature)) {
    out.temperature = Math.min(1, Math.max(0, src.temperature))
  }
  if (typeof src.top_p === "number" && Number.isFinite(src.top_p)) out.top_p = src.top_p
  if (typeof src.top_k === "number" && Number.isFinite(src.top_k)) out.top_k = src.top_k
  if (typeof src.stop === "string" && src.stop !== "") out.stop_sequences = [src.stop]
  else if (Array.isArray(src.stop)) out.stop_sequences = src.stop.filter((x) => typeof x === "string")
  if (typeof src.user === "string" && src.user !== "") out.metadata = { user_id: src.user }

  return out
}

// ── Anthropic response -> OpenAI response ─────────────────────────────────────

export function finishReasonOf(stopReason) {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop"
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length"
    case "tool_use":
      return "tool_calls"
    case "refusal":
      return "content_filter"
    default:
      return stopReason == null ? null : "stop"
  }
}

/** Whether a parsed JSON body looks like an Anthropic Messages response. */
export function isAnthropicMessage(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false
  if (Array.isArray(json.choices)) return false
  if (json.type === "message") return true
  return json.role === "assistant" && Array.isArray(json.content)
}

/** Convert an Anthropic message JSON object into an OpenAI chat.completion object. */
export function anthropicToOpenAi(json, { model } = {}) {
  const blocks = Array.isArray(json?.content) ? json.content : []
  let text = ""
  const reasoning = []
  const toolCalls = []
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text") text += String(block.text ?? "")
    else if (block.type === "thinking") {
      if (block.thinking) reasoning.push(String(block.thinking))
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? `toolu_${toolCalls.length}`),
        type: "function",
        function: { name: String(block.name ?? ""), arguments: JSON.stringify(block.input ?? {}) },
      })
    }
  }
  const message = { role: "assistant", content: text === "" && toolCalls.length > 0 ? null : text || null }
  if (reasoning.length > 0) message.reasoning_content = reasoning.join("")
  if (text === "" && toolCalls.length === 0) message.content = ""
  if (toolCalls.length > 0) message.tool_calls = toolCalls

  const inputTokens = Number(json?.usage?.input_tokens ?? 0)
  const cacheReadTokens = Number(json?.usage?.cache_read_input_tokens ?? json?.usage?.cache_read_tokens ?? 0)
  const cacheWriteTokens = Number(json?.usage?.cache_creation_input_tokens ?? json?.usage?.cache_write_tokens ?? 0)
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  const outputTokens = Number(json?.usage?.output_tokens ?? 0)
  const finishReason = finishReasonOf(json?.stop_reason) ?? (toolCalls.length > 0 ? "tool_calls" : "stop")
  const out = {
    id: String(json?.id ?? "chatcmpl-marvis"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? json?.model ?? ""),
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: outputTokens,
      total_tokens: promptTokens + outputTokens,
      ...(cacheReadTokens || cacheWriteTokens
        ? { prompt_tokens_details: { cached_tokens: cacheReadTokens, cache_write_tokens: cacheWriteTokens } }
        : {}),
    },
  }
  return out
}

/**
 * Render a real OpenAI chat.completion object as an OpenAI chat.completion.chunk SSE stream.
 * Used when a stream request falls back to a non-stream upstream retry: every content, reasoning
 * and tool-call fragment comes from that real completion, never from synthesized text.
 */
export function openAiCompletionToSse(completion, { model } = {}) {
  const choice = Array.isArray(completion?.choices) ? completion.choices[0] ?? {} : {}
  const message = choice?.message && typeof choice.message === "object" ? choice.message : {}
  const id = String(completion?.id ?? "chatcmpl-marvis")
  const created = Number.isFinite(Number(completion?.created)) ? Number(completion.created) : Math.floor(Date.now() / 1000)
  const servedModel = String(model ?? completion?.model ?? "")
  const usage = completion?.usage && typeof completion.usage === "object" ? completion.usage : null
  const frames = []
  const push = (delta, finishReason = null, withUsage = false) => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created,
      model: servedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (withUsage && usage) chunk.usage = usage
    frames.push("data: " + JSON.stringify(chunk) + "\n\n")
  }
  push({ role: "assistant", content: "" })
  if (typeof message.reasoning_content === "string" && message.reasoning_content !== "") {
    push({ reasoning_content: message.reasoning_content })
  }
  if (typeof message.content === "string" && message.content !== "") {
    push({ content: message.content })
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  calls.forEach((call, index) => {
    const fn = call?.function && typeof call.function === "object" ? call.function : {}
    push({
      tool_calls: [
        {
          index,
          id: String(call?.id ?? `toolu_${index}`),
          type: "function",
          function: { name: String(fn.name ?? ""), arguments: String(fn.arguments ?? "") },
        },
      ],
    })
  })
  const finishReason = choice?.finish_reason ?? (calls.length > 0 ? "tool_calls" : "stop")
  push({}, finishReason, true)
  frames.push("data: [DONE]\n\n")
  return frames.join("")
}

// ── Anthropic SSE -> OpenAI SSE ───────────────────────────────────────────────

const ANTHROPIC_EVENTS = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "ping",
  "error",
])

function anthropicEventType(eventName, parsed) {
  const type = typeof parsed?.type === "string" ? parsed.type : eventName
  return ANTHROPIC_EVENTS.has(type) && !Array.isArray(parsed?.choices) ? type : null
}

/**
 * Convert an Anthropic Messages SSE body to OpenAI chat.completion.chunk SSE.
 * OpenAI-shaped events (already containing `choices`, or `[DONE]`) are passed through
 * byte-for-byte once detected, so the bridge is a no-op for the tests' OpenAI fixtures.
 */
export function anthropicSseToOpenAi(body, { model } = {}) {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader()
      const state = {
        id: "chatcmpl-marvis",
        model: String(model ?? ""),
        created: Math.floor(Date.now() / 1000),
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        completionTokens: 0,
        finishReason: null,
        toolIndex: new Map(),
        started: false,
        done: false,
      }
      let mode = null // null = undecided, "anthropic" | "passthrough"
      let buffer = ""
      let pendingRaw = "" // raw text buffered while undecided
      let eventName = ""
      let dataLines = []

      const send = (text) => controller.enqueue(encoder.encode(text))
      const sendChunk = (payload) => send("data: " + JSON.stringify(payload) + "\n\n")
      const baseChunk = (delta, finishReason = null, usage) => {
        const chunk = {
          id: state.id,
          object: "chat.completion.chunk",
          created: state.created,
          model: state.model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        }
        if (usage) chunk.usage = usage
        return chunk
      }
      const usageObject = () => {
        const promptTokens = state.inputTokens + state.cacheReadTokens + state.cacheWriteTokens
        return {
          prompt_tokens: promptTokens,
          completion_tokens: state.completionTokens,
          total_tokens: promptTokens + state.completionTokens,
          ...(state.cacheReadTokens || state.cacheWriteTokens
            ? { prompt_tokens_details: { cached_tokens: state.cacheReadTokens, cache_write_tokens: state.cacheWriteTokens } }
            : {}),
        }
      }
      const toolIndexFor = (blockIndex) => {
        if (!state.toolIndex.has(blockIndex)) state.toolIndex.set(blockIndex, state.toolIndex.size)
        return state.toolIndex.get(blockIndex)
      }

      const anthropicEvent = (name, data) => {
        let parsed = null
        try {
          parsed = JSON.parse(data)
        } catch {
          return
        }
        const type = anthropicEventType(name, parsed)
        if (!type) return
        switch (type) {
          case "message_start": {
            const message = parsed.message ?? {}
            if (message.id) state.id = String(message.id)
            if (message.model) state.model = String(message.model)
            if (message.usage) {
              if (Number.isFinite(Number(message.usage.input_tokens))) state.inputTokens = Number(message.usage.input_tokens)
              if (Number.isFinite(Number(message.usage.cache_read_input_tokens))) state.cacheReadTokens = Number(message.usage.cache_read_input_tokens)
              if (Number.isFinite(Number(message.usage.cache_creation_input_tokens))) state.cacheWriteTokens = Number(message.usage.cache_creation_input_tokens)
            }
            if (!state.started) {
              state.started = true
              sendChunk(baseChunk({ role: "assistant", content: "" }))
            }
            break
          }
          case "content_block_start": {
            const block = parsed.content_block ?? {}
            const index = Number(parsed.index ?? 0)
            if (block.type === "text") {
              if (block.text) sendChunk(baseChunk({ content: String(block.text) }))
            } else if (block.type === "thinking") {
              if (block.thinking) sendChunk(baseChunk({ reasoning_content: String(block.thinking) }))
            } else if (block.type === "tool_use") {
              const ti = toolIndexFor(index)
              sendChunk(
                baseChunk({
                  tool_calls: [
                    {
                      index: ti,
                      id: String(block.id ?? `toolu_${ti}`),
                      type: "function",
                      function: { name: String(block.name ?? ""), arguments: "" },
                    },
                  ],
                }),
              )
            }
            break
          }
          case "content_block_delta": {
            const delta = parsed.delta ?? {}
            const index = Number(parsed.index ?? 0)
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              sendChunk(baseChunk({ content: delta.text }))
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              sendChunk(baseChunk({ reasoning_content: delta.thinking }))
            } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
              const ti = toolIndexFor(index)
              sendChunk(baseChunk({ tool_calls: [{ index: ti, function: { arguments: delta.partial_json } }] }))
            }
            break
          }
          case "message_delta": {
            const stop = parsed.delta?.stop_reason
            if (stop != null) state.finishReason = finishReasonOf(stop) ?? "stop"
            const out = parsed.usage?.output_tokens
            if (out != null && Number.isFinite(Number(out))) state.completionTokens = Number(out)
            if (parsed.usage && Number.isFinite(Number(parsed.usage.cache_read_input_tokens))) state.cacheReadTokens = Number(parsed.usage.cache_read_input_tokens)
            if (parsed.usage && Number.isFinite(Number(parsed.usage.cache_creation_input_tokens))) state.cacheWriteTokens = Number(parsed.usage.cache_creation_input_tokens)
            break
          }
          case "message_stop": {
            if (!state.done) {
              state.done = true
              sendChunk(baseChunk({}, state.finishReason ?? "stop", usageObject()))
              send("data: [DONE]\n\n")
            }
            break
          }
          case "error": {
            const err = parsed.error ?? parsed
            send(
              "data: " +
                JSON.stringify({ error: { message: String(err?.message ?? "upstream error"), type: String(err?.type ?? "upstream_error") } }) +
                "\n\n",
            )
            send("data: [DONE]\n\n")
            break
          }
          default:
            break
        }
      }

      // Feed one raw line (including its trailing newline when present).
      const drainLine = (raw) => {
        const line = raw.replace(/\r?\n$/, "")
        if (line === "") {
          const data = dataLines.join("\n").trim()
          const name = eventName
          eventName = ""
          dataLines = []
          if (mode === "anthropic") {
            if (data && data !== "[DONE]") anthropicEvent(name, data)
            return
          }
          if (mode === "passthrough") return
          // undecided: this is the first complete event; decide by its payload
          let parsed = null
          try {
            parsed = JSON.parse(data)
          } catch {
            parsed = null
          }
          if (data !== "[DONE]" && anthropicEventType(name, parsed) !== null) {
            mode = "anthropic"
            pendingRaw = ""
            anthropicEvent(name, data)
          } else {
            mode = "passthrough"
            send(pendingRaw + raw)
            pendingRaw = ""
          }
          return
        }
        if (mode === null) pendingRaw += raw
        if (line.startsWith("event:")) eventName = line.slice(6).trim()
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
      }

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const text = decoder.decode(value, { stream: true })
          if (mode === "passthrough") {
            send(text)
            continue
          }
          buffer += text
          let cut
          while ((cut = buffer.indexOf("\n")) >= 0) {
            const raw = buffer.slice(0, cut + 1)
            buffer = buffer.slice(cut + 1)
            drainLine(raw)
            if (mode === "passthrough") {
              if (buffer) {
                send(buffer)
                buffer = ""
              }
              break
            }
          }
        }
        const tail = decoder.decode()
        if (mode === "passthrough") {
          if (tail) send(tail)
        } else if (mode === null) {
          if (tail) pendingRaw += tail
          if (pendingRaw) send(pendingRaw)
        } else {
          if (tail) buffer += tail
          if (buffer) {
            drainLine(buffer)
            buffer = ""
          }
          if (dataLines.length > 0) drainLine("\n")
          if (!state.done) {
            state.done = true
            sendChunk(baseChunk({}, state.finishReason ?? "stop", usageObject()))
            send("data: [DONE]\n\n")
          }
        }
        controller.close()
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      return body.cancel(reason)
    },
  })
}

/**
 * Translate a successful upstream response into the OpenAI shape the rest of the loader expects.
 * - Anthropic JSON message (content-type may be text/plain) -> OpenAI chat.completion JSON.
 * - Anthropic SSE (content-type text/event-stream) -> OpenAI chat.completion.chunk SSE stream.
 * - Anything already OpenAI-shaped (has `choices`) is returned untouched (inspect a clone).
 */
/**
 * Translate a successful upstream response into the OpenAI shape the rest of the loader expects.
 * - Anthropic SSE (content-type text/event-stream) -> OpenAI chat.completion.chunk SSE stream.
 * - Anthropic JSON message (content-type may be text/plain on Marvis) -> OpenAI chat.completion
 *   JSON with the same status/headers (except content-type/length when it was typed as JSON).
 * - Anything already OpenAI-shaped (has `choices`) passes through unchanged.
 *
 * Non-SSE bodies are buffered lazily inside the returned stream so this function never waits
 * for the upstream body before resolving (a streaming body may still be open at this point).
 */
export async function translateMessagesResponse(res, { model, wantsStream = false } = {}) {
  if (!res) return res
  const contentType = res.headers.get("content-type") ?? ""
  if (/text\/event-stream/i.test(contentType)) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(anthropicSseToOpenAi(res.body, { model }), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
  if (!res.body) return res
  // A streaming request whose upstream answer is not labelled event-stream is still a stream
  // in practice (Marvis sometimes labels SSE as text/plain). Keep the body untouched and only
  // normalise the content-type so the loader's SSE rewrite sees it.
  if (wantsStream) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  // Keep the body lazy: a non-SSE response may still be an upstream stream that must keep its
  // account slot until the body ends. Marvis sometimes labels the Anthropic JSON message as
  // `text/plain`; that header makes OpenAI clients treat the converted JSON as plain text (the
  // whole JSON ends up in message.content), so advertise JSON for the successful messages
  // bridge path while still converting only after the body has arrived.
  // A length-delimited body is finite JSON: buffer it so an OpenAI-shaped pass-through keeps
  // its original content-length/content-type, while an Anthropic message is converted with a
  // JSON content-type.
  if (res.headers.has("content-length")) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    let json = null
    try {
      json = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      json = null
    }
    if (!isAnthropicMessage(json)) {
      return new Response(bytes, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) })
    }
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("content-type", "application/json; charset=utf-8")
    return new Response(JSON.stringify(anthropicToOpenAi(json, { model })), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
  const reader = res.body.getReader()
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (!/json/i.test(headers.get("content-type") ?? "")) headers.set("content-type", "application/json; charset=utf-8")
  const body = new ReadableStream({
    async start(controller) {
      try {
        const chunks = []
        let total = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength) {
            chunks.push(value)
            total += value.byteLength
          }
        }
        if (total === 0) {
          controller.close()
          return
        }
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        let converted = null
        try {
          const json = JSON.parse(new TextDecoder().decode(bytes))
          if (isAnthropicMessage(json)) {
            converted = new TextEncoder().encode(JSON.stringify(anthropicToOpenAi(json, { model })))
          }
        } catch {
          converted = null
        }
        controller.enqueue(converted || bytes)
        controller.close()
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}
