// Local Marvis desktop login-state parsing (pure text parser; no memory scanning).

import test from "node:test"
import assert from "node:assert/strict"

import { parseLoginState } from "../../src/marvis/desktop.mjs"
import { DEFAULT_TTL_MS, WX_TTL_MS } from "../../src/marvis/expiry.mjs"

const OID = "0123456789ABCDEF0123456789ABCDEF"
const GUID_UPPER = "ABCDEF0123456789ABCDEF0123456789"

test("parseLoginState: cookie shape extracts tokens, loginType WX and memory guid", () => {
  const text = [
    "some prefix bytes",
    `openid=${OID}; accesstoken=AT_COOKIE; refreshtoken=RT_COOKIE; logintype=WX`,
    "other=value",
    `guid=${GUID_UPPER}`,
    "access_token_expire_time=1793000000",
    "trailing garbage",
  ].join(" ")
  const acct = parseLoginState(text)
  assert.equal(acct.openid, OID)
  assert.equal(acct.accessToken, "AT_COOKIE")
  assert.equal(acct.refreshToken, "RT_COOKIE")
  assert.equal(acct.loginType, "2")
  assert.equal(acct.guid, GUID_UPPER.toLowerCase())
  assert.equal(acct.expiresAt, 1_793_000_000_000)
})

test("parseLoginState: cookie shape with QC loginType, no refreshToken and fallback expiry/guid", () => {
  const before = Date.now()
  const text = `openid=${OID}; accesstoken=AT_ONLY; logintype=QC`
  const acct = parseLoginState(text)
  const after = Date.now()
  assert.equal(acct.openid, OID)
  assert.equal(acct.accessToken, "AT_ONLY")
  assert.equal(acct.refreshToken, undefined)
  assert.equal(acct.loginType, "1")
  assert.match(acct.guid, /^[0-9a-f]{32}$/)
  assert.ok(acct.expiresAt >= before + DEFAULT_TTL_MS && acct.expiresAt <= after + DEFAULT_TTL_MS)
})

test("parseLoginState: cookie shape WX fallback TTL is two hours; missing logintype defaults to 1", () => {
  const before = Date.now()
  const wx = parseLoginState(`openid=${OID}; accesstoken=AT; logintype=WX`)
  const after = Date.now()
  assert.ok(wx.expiresAt >= before + WX_TTL_MS && wx.expiresAt <= after + WX_TTL_MS)
  const plain = parseLoginState(`openid=${OID}; accesstoken=AT; Path=/`)
  assert.equal(plain.loginType, "1")
})

test("parseLoginState: structured JSON shape extracts tokens, refreshToken and fallback guid/expiry", () => {
  const before = Date.now()
  const text = `noise {"openid":"${OID}","refreshToken":"RT_JSON","accessToken":"AT_JSON"} noise`
  const acct = parseLoginState(text)
  const after = Date.now()
  assert.equal(acct.openid, OID)
  assert.equal(acct.accessToken, "AT_JSON")
  assert.equal(acct.refreshToken, "RT_JSON")
  assert.equal(acct.loginType, "1")
  assert.match(acct.guid, /^[0-9a-f]{32}$/)
  assert.ok(acct.expiresAt >= before + WX_TTL_MS && acct.expiresAt <= after + WX_TTL_MS)

  const noRefresh = parseLoginState(`{"openid":"${OID}","accessToken":"AT2"}`)
  assert.equal(noRefresh.refreshToken, undefined)
  assert.equal(noRefresh.accessToken, "AT2")
})

test("parseLoginState: unrelated or incomplete text returns null", () => {
  const cases = [
    "",
    null,
    undefined,
    "nothing here",
    `openid=${OID}`,
    `openid=short; accesstoken=AT`,
    `openid=${OID}; accesstoken=; logintype=WX`,
    `{"openid":"${OID}"}`,
    `{"openid":"short","accessToken":"AT"}`,
    `{"accessToken":"AT"}`,
  ]
  for (const text of cases) {
    assert.equal(parseLoginState(text), null, JSON.stringify(text))
  }
})
