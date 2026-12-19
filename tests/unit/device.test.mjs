// Virtual device registry and guid helpers.

import test from "node:test"
import assert from "node:assert/strict"

import { createDeviceRegistry, newDeviceGuid, stateOfUrl } from "../../src/marvis/device.mjs"

test("newDeviceGuid returns distinct 32-char lowercase hex strings", () => {
  const a = newDeviceGuid()
  const b = newDeviceGuid()
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.match(b, /^[0-9a-f]{32}$/)
  assert.notEqual(a, b)
})

test("registry: remember then take is one-shot", () => {
  const r = createDeviceRegistry()
  assert.equal(r.size, 0)
  r.remember("s1", "g1")
  assert.equal(r.size, 1)
  assert.equal(r.take("s1"), "g1")
  assert.equal(r.take("s1"), "", "same state cannot be taken twice")
  assert.equal(r.size, 0)
})

test("registry: concurrent states do not overwrite each other; remember replaces same state", () => {
  const r = createDeviceRegistry()
  r.remember("s1", "g1")
  r.remember("s2", "g2")
  assert.equal(r.size, 2)
  assert.equal(r.take("s2"), "g2")
  assert.equal(r.take("s1"), "g1")
  r.remember("s1", "old")
  r.remember("s1", "new")
  assert.equal(r.size, 1)
  assert.equal(r.take("s1"), "new")
})

test("registry: ignores missing state or guid; missing take returns empty string", () => {
  const r = createDeviceRegistry()
  r.remember("", "g1")
  r.remember("s1", "")
  r.remember(undefined, undefined)
  assert.equal(r.size, 0)
  assert.equal(r.take("missing"), "")
  assert.equal(r.take(""), "")
  assert.equal(r.take(undefined), "")
})

test("registry: entries older than ttlMs are pruned; boundary stays until strictly greater", () => {
  let now = 1000
  const r = createDeviceRegistry({ ttlMs: 100, now: () => now })
  r.remember("s1", "g1")
  now = 1099
  assert.equal(r.size, 1)
  now = 1100
  assert.equal(r.size, 1, "age equal to ttl is not expired yet")
  now = 1101
  assert.equal(r.take("s1"), "")
  assert.equal(r.size, 0)
})

test("registry: remember prunes expired entries and size getter reflects pruning", () => {
  let now = 0
  const r = createDeviceRegistry({ ttlMs: 50, now: () => now })
  r.remember("a", "ga")
  now = 40
  r.remember("b", "gb")
  now = 80
  assert.equal(r.take("a"), "")
  assert.equal(r.take("b"), "gb")
  now = 200
  r.remember("c", "gc")
  assert.equal(r.size, 1)
  now = 251
  assert.equal(r.size, 0)
})

test("stateOfUrl extracts state or returns empty string on bad input", () => {
  assert.equal(stateOfUrl("https://x/cb?code=1&state=31.117"), "31.117")
  assert.equal(stateOfUrl("https://x/cb?code=1&state="), "")
  assert.equal(stateOfUrl("https://x/cb?code=1"), "")
  assert.equal(stateOfUrl("not a url"), "")
  assert.equal(stateOfUrl(undefined), "")
  assert.equal(stateOfUrl(null), "")
  assert.equal(stateOfUrl(new URL("https://x/cb?state=abc")), "abc")
})
