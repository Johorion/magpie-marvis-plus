// Response model echo rewrite: JSON, SSE, cross-chunk, passthrough.

import test from "node:test"
import assert from "node:assert/strict"

import {
  servedEchoModelFor,
  rewriteServedModelJsonText,
  rewriteSseDataLine,
  rewriteSseStream,
  rewriteServedModelResponse,
} from "../../src/pipeline/echo-model.mjs"
import { sseResponse } from "../fixtures/helpers.mjs"

const FAKE = "deepseek-v4-flash-202605"
const REQUESTED = "deepseek-v4.1-flash-1214"
const SLOT = "deepseek-v4.1-flash-official"

async function textOf(response) {
  return response.text()
}

test("servedEchoModelFor: fake label -> requested model; slot -> its own display id; other/null", () => {
  assert.equal(servedEchoModelFor(FAKE, REQUESTED), REQUESTED)
  assert.equal(servedEchoModelFor(FAKE, "hy4-flash"), "hy4-flash")
  assert.equal(servedEchoModelFor(SLOT, REQUESTED), REQUESTED)
  assert.equal(servedEchoModelFor("hunyuan-turbos-vision", REQUESTED), "qwen3.8-27b")
  assert.equal(servedEchoModelFor("hy3-preview-agent-real", REQUESTED), "hy4-flash")
  for (const other of ["deepseek-v4-1-flash-261017", "some-other-model", "default", "", null, undefined, 42, {}]) {
    assert.equal(servedEchoModelFor(other, REQUESTED), null, String(other))
  }
})

test("rewriteServedModelJsonText: rewrites fake label and slot echo; keeps other fields", () => {
  const payload = {
    id: "chatcmpl-test",
    object: "chat.completion",
    model: FAKE,
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  }
  const out = JSON.parse(rewriteServedModelJsonText(JSON.stringify(payload), REQUESTED))
  assert.equal(out.model, REQUESTED)
  assert.deepEqual(out.choices, payload.choices)
  assert.equal(out.id, "chatcmpl-test")

  const slotOut = JSON.parse(rewriteServedModelJsonText(JSON.stringify({ model: SLOT, choices: [] }), REQUESTED))
  assert.equal(slotOut.model, REQUESTED)
})

test("rewriteServedModelJsonText: cross-slot response maps to that slot's own display id", () => {
  for (const [served, expected] of [
    ["hunyuan-turbos-vision", "qwen3.8-27b"],
    ["hy3-preview-agent-real", "hy4-flash"],
    [SLOT, REQUESTED],
  ]) {
    const out = JSON.parse(rewriteServedModelJsonText(JSON.stringify({ model: served, choices: [] }), REQUESTED))
    assert.equal(out.model, expected)
  }
})

test("rewriteServedModelJsonText: unknown models and literals in body content are untouched", () => {
  for (const other of ["deepseek-v4-1-flash-261017", "some-other-model", "default", "totally-unknown-model"]) {
    const raw = JSON.stringify({ model: other, choices: [] })
    assert.equal(rewriteServedModelJsonText(raw, REQUESTED), raw)
  }
  const literal = JSON.stringify({
    model: "deepseek-v4-1-flash-261017",
    choices: [{ message: { content: `槽位名 ${SLOT} 只是正文` } }],
  })
  assert.equal(rewriteServedModelJsonText(literal, REQUESTED), literal)
  const fakeLiteral = JSON.stringify({
    model: "some-other-model",
    choices: [{ message: { content: FAKE } }],
  })
  assert.equal(rewriteServedModelJsonText(fakeLiteral, REQUESTED), fakeLiteral)
})

test("rewriteServedModelJsonText: malformed JSON, non-object JSON and missing requestedModel pass through", () => {
  const broken = `{"model":"${FAKE}", "choices":[`
  assert.equal(rewriteServedModelJsonText(broken, REQUESTED), broken)
  assert.equal(rewriteServedModelJsonText("null", REQUESTED), "null")
  assert.equal(rewriteServedModelJsonText('"string"', REQUESTED), '"string"')
  assert.equal(rewriteServedModelJsonText("[]", REQUESTED), "[]")
  const valid = JSON.stringify({ model: FAKE })
  assert.equal(rewriteServedModelJsonText(valid, null), valid)
  assert.equal(rewriteServedModelJsonText(valid, ""), valid)
  // no echo label anywhere: returns input string without parsing
  const plain = "  { not really json"
  assert.equal(rewriteServedModelJsonText(plain, REQUESTED), plain)
})

test("rewriteSseDataLine: rewrites model on data lines only, preserving prefix and exact formatting for other lines", () => {
  const fakeLine = `data: {"model":"${FAKE}","choices":[{"delta":{"content":"${FAKE}"}}]}`
  const out = rewriteSseDataLine(fakeLine, REQUESTED)
  const payload = JSON.parse(out.slice("data: ".length))
  assert.equal(payload.model, REQUESTED)
  assert.equal(payload.choices[0].delta.content, FAKE, "content literal untouched")

  const slotLine = `data: {"model":"${SLOT}","choices":[{"delta":{"content":"${SLOT}"}}]}`
  assert.equal(JSON.parse(rewriteSseDataLine(slotLine, REQUESTED).slice(6)).model, REQUESTED)
  assert.equal(JSON.parse(rewriteSseDataLine(slotLine, REQUESTED).slice(6)).choices[0].delta.content, SLOT)

  const cross = `data: {"model":"hunyuan-turbos-vision","choices":[]}`
  assert.equal(JSON.parse(rewriteSseDataLine(cross, REQUESTED).slice(6)).model, "qwen3.8-27b")

  const noSpace = `data:{"model":"${FAKE}"}`
  const noSpaceOut = rewriteSseDataLine(noSpace, REQUESTED)
  assert.ok(noSpaceOut.startsWith("data:{"))
  assert.equal(JSON.parse(noSpaceOut.slice(5)).model, REQUESTED)

  const tabbed = `data:\t{"model":"${FAKE}"}`
  assert.ok(rewriteSseDataLine(tabbed, REQUESTED).startsWith("data:\t{"))
})

test("rewriteSseDataLine: non-data, DONE, unknown models, broken JSON and missing requestedModel pass through", () => {
  const untouched = [
    "",
    ": ping",
    "event: message",
    "id: 1",
    "data: [DONE]",
    "data: ",
    `data: {"model":"deepseek-v4-1-flash-261017","choices":[{"delta":{"content":"${SLOT}"}}]}`,
    `data: {"model":"something-real","choices":[]}`,
    `data: {broken json "model":"${FAKE}"`,
    `data: {broken json "model":"${SLOT}"`,
    "data: plain text",
    "other:\"model\":\"deepseek-v4-flash-202605\"",
  ]
  for (const line of untouched) {
    assert.equal(rewriteSseDataLine(line, REQUESTED), line, JSON.stringify(line))
  }
  const target = `data: {"model":"${FAKE}"}`
  assert.equal(rewriteSseDataLine(target, null), target)
  assert.equal(rewriteSseDataLine(target, ""), target)
})

test("rewriteSseStream: model name split across chunks is rewritten; CRLF, blank lines and [DONE] preserved", async () => {
  const chunks = [
    `data: {"id":"chatcmpl-1","model":"deepseek-v4-fl`,
    `ash-202605","choices":[{"delta":{"content":"po"}}]}\n\n`,
    `data: {"id":"chatcmpl-2","model":"deepseek-v4-fl`,
    `ash-202605","choices":[{"delta":{"content":"ng"}}]}\r\n\r\n`,
    "data: [DONE]\n\n",
  ]
  const encoder = new TextEncoder()
  const upstream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  const text = await new Response(rewriteSseStream(upstream, REQUESTED)).text()
  assert.equal(text.includes(FAKE), false)
  assert.ok(text.includes("\r\n\r\n"), "CRLF line endings preserved")
  assert.ok(text.endsWith("data: [DONE]\n\n"), "[DONE] and trailing blank line preserved")
  const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
  assert.equal(dataLines.length, 2)
  const payloads = dataLines.map((line) => JSON.parse(line.slice(6)))
  for (const payload of payloads) assert.equal(payload.model, REQUESTED)
  assert.equal(payloads[0].choices[0].delta.content, "po")
  assert.equal(payloads[1].choices[0].delta.content, "ng")
})

test("rewriteSseStream: slot-name echo split across chunks rewritten, content literal untouched", async () => {
  const encoder = new TextEncoder()
  const chunks = [
    `data: {"id":"1","model":"deepseek-v4.1-flash-offi`,
    `cial","choices":[{"delta":{"content":"${SLOT}"}}]}\n\n`,
    `data: {"id":"2","model":"${SLOT}","choices":[{"delta":{"content":"ng"}}]}\n\n`,
    "data: [DONE]\n\n",
  ]
  const upstream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  const text = await new Response(rewriteSseStream(upstream, REQUESTED)).text()
  const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
  assert.equal(dataLines.length, 2)
  const payloads = dataLines.map((line) => JSON.parse(line.slice(6)))
  for (const payload of payloads) assert.equal(payload.model, REQUESTED)
  assert.equal(payloads[0].choices[0].delta.content, SLOT)
  assert.equal(payloads[1].choices[0].delta.content, "ng")
})

test("rewriteSseStream: completely untouched lines reproduce input byte-for-byte", async () => {
  const lines = [
    `data: {"model":"deepseek-v4-1-flash-261017","choices":[{"delta":{"content":"${SLOT}"}}]}\n\n`,
    `data: {"model":"something-real","choices":[]}\n\n`,
    `data: {broken json "model":"${FAKE}"\n\n`,
    "data: [DONE]\n\n",
    "event: custom\r\n",
    "id: 7\r\n\r\n",
  ]
  const encoder = new TextEncoder()
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join("")))
      controller.close()
    },
  })
  const text = await new Response(rewriteSseStream(upstream, REQUESTED)).text()
  assert.equal(text, lines.join(""))
})

test("rewriteSseStream: final line without trailing newline is flushed, multi-byte UTF-8 split across chunks decoded", async () => {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(`data: {"model":"${FAKE}","choices":[{"delta":{"content":"你好"}}]}`)
  // split inside the three-byte UTF-8 sequence for 你
  const cut = bytes.length - 10
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut))
      controller.enqueue(bytes.slice(cut))
      controller.close()
    },
  })
  const text = await new Response(rewriteSseStream(upstream, REQUESTED)).text()
  const payload = JSON.parse(text.slice(6))
  assert.equal(payload.model, REQUESTED)
  assert.equal(payload.choices[0].delta.content, "你好")
})

test("rewriteSseStream: emits complete lines before upstream EOF", async () => {
  const encoder = new TextEncoder()
  let upstream
  const body = new ReadableStream({
    start(controller) {
      upstream = controller
    },
  })
  const out = rewriteSseStream(body, REQUESTED)
  const reader = out.getReader()
  upstream.enqueue(encoder.encode(`data: {"model":"${FAKE}","choices":[]}\n\n`))
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out: stream buffered until EOF")), 2000)),
  ])
  assert.equal(first.done, false)
  const chunk = new TextDecoder().decode(first.value)
  assert.ok(chunk.includes(REQUESTED))
  assert.equal(chunk.includes(FAKE), false)
  upstream.enqueue(encoder.encode("data: [DONE]\n\n"))
  upstream.close()
  let rest = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    rest += new TextDecoder().decode(value)
  }
  assert.ok(rest.includes("[DONE]"))
})

test("rewriteServedModelResponse: JSON response is rewritten and content-length removed", async () => {
  const payload = JSON.stringify({ model: FAKE, choices: [{ message: { content: "pong" } }] })
  const res = new Response(payload, {
    status: 200,
    headers: { "content-type": "application/json", "content-length": String(payload.length), "x-keep": "yes" },
  })
  const out = await rewriteServedModelResponse(res, REQUESTED, false)
  assert.equal(out.headers.get("content-type"), "application/json")
  assert.equal(out.headers.get("content-length"), null)
  assert.equal(out.headers.get("x-keep"), "yes")
  const json = await out.json()
  assert.equal(json.model, REQUESTED)
  assert.equal(json.choices[0].message.content, "pong")
})

test("rewriteServedModelResponse: broken JSON body passes through unchanged", async () => {
  const broken = `{"model":"${FAKE}", "choices":[`
  const res = new Response(broken, { status: 200, headers: { "content-type": "application/json" } })
  const out = await rewriteServedModelResponse(res, REQUESTED, false)
  assert.equal(await out.text(), broken)
})

test("rewriteServedModelResponse: SSE under event-stream rewrites model and removes content-length", async () => {
  const line = `data: {"model":"${SLOT}","choices":[]}\n\n`
  const res = sseResponse([line], "text/event-stream", { "content-length": "999" })
  const out = await rewriteServedModelResponse(res, REQUESTED, true)
  assert.equal(out.headers.get("content-type"), "text/event-stream")
  assert.equal(out.headers.get("content-length"), null)
  const text = await out.text()
  assert.equal(JSON.parse(text.split("\n")[0].slice(6)).model, REQUESTED)
})

test("rewriteServedModelResponse: text/plain response with wantsStream is treated as SSE", async () => {
  const line = `data: {"model":"${FAKE}","choices":[]}\n\n`
  const res = sseResponse([line], "text/plain; charset=utf-8", { "content-length": "999" })
  const out = await rewriteServedModelResponse(res, REQUESTED, true)
  assert.equal(out.headers.get("content-length"), null)
  const text = await out.text()
  assert.equal(JSON.parse(text.split("\n")[0].slice(6)).model, REQUESTED)
})

test("rewriteServedModelResponse: non-SSE / non-JSON response is returned untouched", async () => {
  const html = `<html><body>model ${FAKE}</body></html>`
  const res = new Response(html, { status: 200, headers: { "content-type": "text/html" } })
  const out = await rewriteServedModelResponse(res, REQUESTED, false)
  assert.equal(out, res, "same response object")
  assert.equal(await out.text(), html)
  assert.equal(out.headers.get("content-type"), "text/html")

  const plainNoStream = new Response(`data: {"model":"${FAKE}"}\n\n`, {
    status: 200,
    headers: { "content-type": "text/plain" },
  })
  const out2 = await rewriteServedModelResponse(plainNoStream, REQUESTED, false)
  assert.equal(out2, plainNoStream)
})

test("rewriteServedModelResponse: missing requestedModel or body returns the original response", async () => {
  const res = new Response(JSON.stringify({ model: FAKE }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
  assert.equal(await rewriteServedModelResponse(res, null, false), res)
  assert.equal(await rewriteServedModelResponse(res, "", false), res)
  const empty = new Response(null, { status: 200, headers: { "content-type": "application/json" } })
  assert.equal(await rewriteServedModelResponse(empty, REQUESTED, false), empty)
})

test("rewriteServedModelResponse: JSON with text/html content-type is not parsed as JSON", async () => {
  const html = JSON.stringify({ model: FAKE })
  const res = new Response(html, { status: 200, headers: { "content-type": "text/html" } })
  const out = await rewriteServedModelResponse(res, REQUESTED, false)
  assert.equal(await out.text(), html)
})

test("rewriteServedModelResponse: rewrites strip content-encoding and content-length on JSON and SSE", async () => {
  const jsonRes = new Response(JSON.stringify({ model: FAKE }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": "999",
    },
  })
  const jsonOut = await rewriteServedModelResponse(jsonRes, REQUESTED, false)
  assert.equal(jsonOut.headers.get("content-encoding"), null)
  assert.equal(jsonOut.headers.get("content-length"), null)
  assert.equal((await jsonOut.json()).model, REQUESTED)

  const sseRes = sseResponse([`data: {"model":"${FAKE}"}\n\n`], "text/event-stream", {
    "content-encoding": "br",
    "content-length": "999",
  })
  const sseOut = await rewriteServedModelResponse(sseRes, REQUESTED, true)
  assert.equal(sseOut.headers.get("content-encoding"), null)
  assert.equal(sseOut.headers.get("content-length"), null)
  assert.match(await sseOut.text(), new RegExp(REQUESTED))
})
