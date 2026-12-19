// Login expiry normalization: absolute seconds/ms vs relative seconds + fallbacks.

import test from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_TTL_MS,
  WX_TTL_MS,
  expiresAtOf,
  ttlFor,
} from "../../src/marvis/expiry.mjs"

const NOW = 1_800_000_000_000

test("TTL constants: 30 days default, 2 hours WeChat", () => {
  assert.equal(DEFAULT_TTL_MS, 30 * 24 * 60 * 60_000)
  assert.equal(WX_TTL_MS, 2 * 60 * 60_000)
  assert.ok(WX_TTL_MS * 100 < DEFAULT_TTL_MS)
})

test("expiresAtOf: absolute seconds (10 digits, number or string) multiplied by 1000", () => {
  assert.equal(expiresAtOf({ access_token_expire_time: "1796545945" }, { now: NOW }), 1_796_545_945_000)
  assert.equal(expiresAtOf({ access_token_expire_time: 1_796_545_945 }, { now: NOW }), 1_796_545_945_000)
})

test("expiresAtOf: absolute milliseconds (13 digits) kept as-is", () => {
  assert.equal(expiresAtOf({ access_token_expire_time: 1_796_545_945_000 }, { now: NOW }), 1_796_545_945_000)
  assert.equal(expiresAtOf({ access_token_expire_time: "1796545945000" }, { now: NOW }), 1_796_545_945_000)
})

test("expiresAtOf: relative expires_in seconds added to now", () => {
  assert.equal(expiresAtOf({ expires_in: "7200" }, { now: NOW }), NOW + 7_200_000)
  assert.equal(expiresAtOf({ expires_in: 2591962 }, { now: NOW }), NOW + 2_591_962_000)
  assert.equal(expiresAtOf({ expires_in: 7200.5 }, { now: NOW }), NOW + 7_200_500)
})

test("expiresAtOf: fallback when no usable expiry field; absolute beats relative", () => {
  assert.equal(expiresAtOf({}, { now: NOW }), NOW + DEFAULT_TTL_MS)
  assert.equal(expiresAtOf(undefined, { now: NOW }), NOW + DEFAULT_TTL_MS)
  assert.equal(expiresAtOf(null, { now: NOW }), NOW + DEFAULT_TTL_MS)
  assert.equal(expiresAtOf({}, { now: NOW, fallbackMs: 1234 }), NOW + 1234)
  assert.equal(
    expiresAtOf({ access_token_expire_time: 1_796_545_945, expires_in: 7200 }, { now: NOW }),
    1_796_545_945_000,
  )
  assert.equal(expiresAtOf({ access_token_expire_time: 0, expires_in: 60 }, { now: NOW }), NOW + 60_000)
})

test("expiresAtOf: invalid or non-positive values are ignored", () => {
  const invalid = [
    { access_token_expire_time: 0 },
    { access_token_expire_time: -5 },
    { access_token_expire_time: "abc" },
    { access_token_expire_time: 0, expires_in: 0 },
    { expires_in: -10 },
    { expires_in: "not-a-number" },
    { expires_in: null },
  ]
  for (const info of invalid) {
    assert.equal(expiresAtOf(info, { now: NOW }), NOW + DEFAULT_TTL_MS, JSON.stringify(info))
  }
})

test("expiresAtOf defaults now to Date.now()", () => {
  const before = Date.now()
  const at = expiresAtOf({ expires_in: 1 })
  const after = Date.now()
  assert.ok(at >= before + 1000 && at <= after + 1000)
})

test("ttlFor: WeChat (2/WX/WXAPP) is 2h; QQ and unknown are 30d", () => {
  for (const v of ["2", "WX", "wx", "WXAPP", "wxapp"]) assert.equal(ttlFor(v), WX_TTL_MS, String(v))
  for (const v of ["1", "QC", "qc", "", undefined, null, "other"]) assert.equal(ttlFor(v), DEFAULT_TTL_MS, String(v))
})
