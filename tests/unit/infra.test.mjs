// Fingerprint helpers and log redaction.

import test from "node:test"
import assert from "node:assert/strict"

import {
  USKEY_BYTES,
  localUskey,
  syntheticUskey,
  uskeyOf,
  qimei36,
  usingNativeFingerprint,
  fingerprintHint,
} from "../../src/marvis/fingerprint.mjs"
import { redactText, redactHeaders } from "../../src/infra/redact.mjs"

test("fingerprint helpers: local uskey shape, empty qimei36 and diagnostics", () => {
  assert.equal(USKEY_BYTES, 376)
  for (const value of [localUskey(), syntheticUskey(), uskeyOf("marvis_client"), uskeyOf()]) {
    assert.equal(typeof value, "string")
    assert.match(value, /^[A-Za-z0-9+/]+=*$/)
    const decoded = Buffer.from(value, "base64")
    assert.equal(decoded.length, USKEY_BYTES)
  }
  assert.notEqual(localUskey(), localUskey())
  assert.equal(qimei36(), "")
  assert.equal(usingNativeFingerprint(), false)
  assert.equal(typeof fingerprintHint(), "string")
  assert.match(fingerprintHint(), /本地生成设备指纹/)
})

test("redactText masks bearer tokens, auth headers, token fields and key-like strings", () => {
  const cases = [
    ["Authorization: Bearer abcdef123456", "Authorization: Bearer [REDACTED]"],
    ["Ual-Access-Access-Token: secret-value-123", "Ual-Access-Access-Token: [REDACTED]"],
    ["Ual-Access-Openid=abcd1234", "Ual-Access-Openid=[REDACTED]"],
    ['{"access_token":"tok_verysecret","refresh_token":"rt_verysecret"}', '{"access_token":"[REDACTED]","refresh_token":"[REDACTED]"}'],
    ["accessToken=abc123 refreshToken=def456 uskey=ghi789 openid=jkl012", "accessToken=[REDACTED] refreshToken=[REDACTED] uskey=[REDACTED] openid=[REDACTED]"],
    ["key-1234567890abcdef and sk-1234567890abcdef", "[REDACTED] and [REDACTED]"],
  ]
  for (const [input, expected] of cases) {
    assert.equal(redactText(input), expected, input)
  }
  assert.equal(redactText(undefined), "")
  assert.equal(redactText(123), "123")
  assert.equal(redactText("plain text"), "plain text")
})

test("redactHeaders masks sensitive header names for object, Headers and array inputs", () => {
  const out = redactHeaders({
    Authorization: "Bearer abcdef123",
    "Ual-Access-Access-Token": "tok",
    "Ual-Access-Openid": "oid",
    "Ual-Access-MarvisExt": "ext",
    Cookie: "a=b",
    "X-Signature": "sig",
    "User-Agent": "AsyncOpenAI/Python 2.32.0",
    "X-Other": "Bearer abcdef123",
  })
  assert.equal(out.Authorization, "[REDACTED]")
  assert.equal(out["Ual-Access-Access-Token"], "[REDACTED]")
  assert.equal(out["Ual-Access-Openid"], "[REDACTED]")
  assert.equal(out["Ual-Access-MarvisExt"], "[REDACTED]")
  assert.equal(out.Cookie, "[REDACTED]")
  assert.equal(out["X-Signature"], "[REDACTED]")
  assert.equal(out["User-Agent"], "AsyncOpenAI/Python 2.32.0")
  assert.equal(out["X-Other"], "Bearer [REDACTED]")

  const h = new Headers({ authorization: "Bearer abcdef123", "x-plain": "ok" })
  assert.deepEqual(redactHeaders(h), { authorization: "[REDACTED]", "x-plain": "ok" })
  assert.deepEqual(redactHeaders([["Cookie", "x"], ["Accept", "*/*"]]), { Cookie: "[REDACTED]", Accept: "*/*" })
  assert.deepEqual(redactHeaders(), {})
})
