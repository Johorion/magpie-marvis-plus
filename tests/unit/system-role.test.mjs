// system/developer messages are rewritten to user messages for Marvis (see system-role.mjs).

import test from "node:test"
import assert from "node:assert/strict"

import { systemMessagesAsUser, isBlankMessageContent } from "../../src/pipeline/system-role.mjs"

test("system and developer messages become user messages in place, content untouched", () => {
  const messages = [
    { role: "system", content: "You are a helpful assistant.\nSecond line." },
    { role: "user", content: "ping" },
    { role: "assistant", content: "pong" },
    { role: "developer", content: "Be brief." },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ]
  const out = systemMessagesAsUser(messages)
  assert.notEqual(out, messages)
  assert.equal(out.length, 5)
  assert.deepEqual(out[0], { role: "user", content: "You are a helpful assistant.\nSecond line." })
  assert.equal(out[1], messages[1])
  assert.equal(out[2], messages[2])
  assert.deepEqual(out[3], { role: "user", content: "Be brief." })
  assert.equal(out[4], messages[4])
  assert.equal(messages[0].role, "system", "input is not mutated")
})

test("system messages with no content are dropped", () => {
  const messages = [
    { role: "system", content: "" },
    { role: "system", content: "   \n\t" },
    { role: "system", content: null },
    { role: "system" },
    { role: "system", content: [] },
    { role: "system", content: [{ type: "text", text: "  " }] },
    { role: "user", content: "ping" },
  ]
  const out = systemMessagesAsUser(messages)
  assert.deepEqual(out, [{ role: "user", content: "ping" }])
})

test("array content is preserved when system becomes user", () => {
  const part = { type: "text", text: "You are helpful." }
  const out = systemMessagesAsUser([{ role: "system", content: [part] }, { role: "user", content: "hi" }])
  assert.equal(out[0].role, "user")
  assert.equal(out[0].content[0], part)
})

test("no system/developer messages returns the same array", () => {
  const messages = [{ role: "user", content: "ping" }]
  assert.equal(systemMessagesAsUser(messages), messages)
  assert.equal(systemMessagesAsUser(undefined), undefined)
})

test("isBlankMessageContent handles strings, arrays and non-text parts", () => {
  assert.equal(isBlankMessageContent(""), true)
  assert.equal(isBlankMessageContent(" x "), false)
  assert.equal(isBlankMessageContent([{ type: "text", text: "" }]), true)
  assert.equal(isBlankMessageContent([{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }]), false)
})
