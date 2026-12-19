// Response `model` echo rewrite.
// Upstream may return a known fake label (e.g. deepseek-v4-flash-202605) or echo a
// TABLE slot id (e.g. deepseek-v4.1-flash-official). Rewrite only those known values:
// fake label -> requestedModel, slot id -> DISPLAY_BY_SLOT[slot]. Never rewrite any
// other model value, so real swaps stay visible to magpie's swapped detection.

import {
  DISPLAY_BY_SLOT,
  FAKE_SERVED_MODEL_LABELS,
  isFakeServedModelLabel,
} from "../marvis/catalog.mjs"
import { transformSseStream } from "./sse.mjs"

const ECHO_LABELS = Object.freeze([
  ...Object.keys(FAKE_SERVED_MODEL_LABELS),
  ...Object.keys(DISPLAY_BY_SLOT),
])

function containsEchoLabel(text) {
  for (const label of ECHO_LABELS) {
    if (text.includes(label)) return true
  }
  return false
}

export function servedEchoModelFor(value, requestedModel) {
  if (typeof value !== "string") return null
  if (isFakeServedModelLabel(value)) return requestedModel
  if (Object.prototype.hasOwnProperty.call(DISPLAY_BY_SLOT, value)) return DISPLAY_BY_SLOT[value]
  return null
}

export function rewriteServedModelJsonText(text, requestedModel) {
  if (!requestedModel || !containsEchoLabel(text)) return text
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return text
  }
  if (!json || typeof json !== "object") return text
  const echo = servedEchoModelFor(json.model, requestedModel)
  if (echo === null || echo === json.model) return text
  json.model = echo
  return JSON.stringify(json)
}

export function rewriteSseDataLine(line, requestedModel) {
  if (!requestedModel || !line.startsWith("data:") || !containsEchoLabel(line)) return line
  const match = /^(data:[ \t]?)(.*)$/.exec(line)
  if (!match) return line
  const prefix = match[1]
  const payload = match[2]
  if (!payload || payload.trim() === "[DONE]") return line
  let json
  try {
    json = JSON.parse(payload)
  } catch {
    return line
  }
  if (!json || typeof json !== "object") return line
  const echo = servedEchoModelFor(json.model, requestedModel)
  if (echo === null || echo === json.model) return line
  json.model = echo
  return prefix + JSON.stringify(json)
}

export function rewriteSseStream(body, requestedModel) {
  return transformSseStream(body, (line) => rewriteSseDataLine(line, requestedModel))
}

/** Rewrite successful response bodies (SSE or JSON) based on the original content-type. */
export async function rewriteServedModelResponse(res, requestedModel, wantsStream) {
  if (!requestedModel || !res.body) return res
  const contentType = res.headers.get("content-type") ?? ""
  const looksSse =
    /event-stream/i.test(contentType) ||
    (wantsStream && !/json/i.test(contentType) && (!contentType || /text\/plain/i.test(contentType)))
  const looksJson = !looksSse && /json/i.test(contentType)
  if (!looksSse && !looksJson) return res

  if (looksSse) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewriteSseStream(res.body, requestedModel), { status: res.status, headers })
  }

  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  const next = rewriteServedModelJsonText(text, requestedModel)
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(next, { status: res.status, headers })
}
