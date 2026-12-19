// OAuth login: authorize URLs, code extraction, cookie parsing, callback/exchange (network mocked).

import test from "node:test"
import assert from "node:assert/strict"

import {
  authorizeUrl,
  extractCode,
  pastedInputOf,
  parseSetCookies,
  accountFromCookies,
  exchangeCode,
  stateOf,
  parseCallback,
} from "../../src/marvis/login.mjs"
import { BASE, QQ_APP_ID, WX_APP_ID } from "../../src/marvis/catalog.mjs"
import { DEFAULT_TTL_MS, WX_TTL_MS } from "../../src/marvis/expiry.mjs"
import { stubGlobalFetch, jsonResponse, oauthOk302 } from "../fixtures/helpers.mjs"

const GUID = "0123456789abcdef0123456789abcdef"
const CODE = "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4"
const OAUTH_PATH = "/marvis_client_login/marvis_oauth"

test("authorizeUrl QQ: graph.qq.com with client_id, redirect_uri login_type=QC and numeric state", () => {
  const url = new URL(authorizeUrl("QC", GUID))
  assert.equal(url.origin + url.pathname, "https://graph.qq.com/oauth2.0/authorize")
  assert.equal(url.searchParams.get("which"), "Login")
  assert.equal(url.searchParams.get("display"), "pc")
  assert.equal(url.searchParams.get("response_type"), "code")
  assert.equal(url.searchParams.get("client_id"), QQ_APP_ID)
  assert.equal(url.searchParams.get("redirect_uri"), `${BASE}${OAUTH_PATH}?login_type=QC`)
  assert.ok(url.searchParams.get("state"))
  assert.equal(Number.isFinite(Number(url.searchParams.get("state"))), true, "QQ state must look like a decimal")
})

test("authorizeUrl WX: open.weixin.qq.com with appid and state = device guid", () => {
  const url = new URL(authorizeUrl("WX", GUID))
  assert.equal(url.origin + url.pathname, "https://open.weixin.qq.com/connect/qrconnect")
  assert.equal(url.searchParams.get("appid"), WX_APP_ID)
  assert.equal(url.searchParams.get("response_type"), "code")
  assert.equal(url.searchParams.get("scope"), "snsapi_login")
  assert.equal(url.searchParams.get("state"), GUID)
  assert.equal(url.searchParams.get("redirect_uri"), `${BASE}${OAUTH_PATH}?login_type=WX`)
})

test("extractCode: bare code, URL, query text, JSON shapes and percent decoding", () => {
  assert.equal(extractCode(CODE), CODE)
  assert.equal(extractCode(`https://x.y/cb?code=${CODE}&state=1.5`), CODE)
  assert.equal(extractCode("https://x.y/cb?code=ABC"), "ABC")
  assert.equal(extractCode("https://x.y/cb?code=A%2FB"), "A/B", "URLSearchParams decodes")
  assert.equal(extractCode(`login_type=QC&code=${CODE}&state=1.5`), CODE)
  assert.equal(extractCode("code=ABCDE"), "ABCDE")
  assert.equal(extractCode("x?code=ABCD%5F"), "ABCD_")
  assert.equal(extractCode(`  ${CODE}  `), CODE)
  assert.equal(extractCode('{"code":"ABCDE"}'), "ABCDE")
  assert.equal(extractCode('{"user_info":{"code":"ABCDE"}}'), "ABCDE")
  assert.equal(extractCode('{"data":{"code":"ABCDE"}}'), "ABCDE")
  assert.equal(extractCode('{"code":"ABC"}'), null, "short JSON code rejected")
  assert.equal(extractCode('{"code":12345}'), null)
  assert.equal(extractCode("{broken"), null)
})

test("extractCode: empty, short, oversized-free invalid and bare junk return null", () => {
  for (const input of [undefined, null, "", "   ", "short", "abc def", "abc!", "{}", "code="]) {
    assert.equal(extractCode(input), null, JSON.stringify(input))
  }
  assert.equal(extractCode("ABCDEFGH"), "ABCDEFGH")
  assert.equal(extractCode("ABCD_EF-1"), "ABCD_EF-1")
})

test("pastedInputOf prefers the candidate containing a code, else the last non-empty candidate", () => {
  const url = `https://yybadaccess.3g.qq.com${OAUTH_PATH}?login_type=QC&code=${CODE}&state=1.5`
  assert.equal(pastedInputOf(url, ""), url)
  assert.equal(pastedInputOf("", url), url)
  assert.equal(pastedInputOf("junk", url), url)
  assert.equal(pastedInputOf(CODE, ""), CODE)
  assert.equal(pastedInputOf(undefined, undefined), "")
  assert.equal(pastedInputOf(null, "   "), "")
  assert.equal(pastedInputOf("junk", "more junk"), "more junk")
})

test("stateOf extracts state from URL or fallback regex; empty string otherwise", () => {
  assert.equal(stateOf(`https://x.y${OAUTH_PATH}?code=C&state=31.1177412`), "31.1177412")
  assert.equal(stateOf(`https://x.y${OAUTH_PATH}?code=C`), "")
  assert.equal(stateOf("not a url?state=abc"), "abc")
  assert.equal(stateOf(""), "")
  assert.equal(stateOf(undefined), "")
  assert.equal(stateOf(null), "")
})

test("parseSetCookies: Expires commas do not split; first value wins; malformed skipped", () => {
  const headers = new Headers()
  headers.append("set-cookie", "openid=ABC; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Path=/")
  headers.append("set-cookie", "accesstoken=T1; Path=/; Domain=.qq.com")
  headers.append("set-cookie", "openid=SECOND; Path=/")
  headers.append("set-cookie", "token=a=b; Path=/")
  headers.append("set-cookie", "=nameless; Path=/")
  headers.append("set-cookie", "nofields; Path=/")
  const jar = parseSetCookies(headers)
  assert.equal(jar.get("openid"), "ABC")
  assert.equal(jar.get("accesstoken"), "T1")
  assert.equal(jar.get("token"), "a=b")
  assert.equal(jar.has(""), false)
  assert.equal(jar.has("nofields"), false)
})

test("parseSetCookies: falls back to get('set-cookie') splitting when getSetCookie is absent", () => {
  const fake = {
    get: (name) =>
      name.toLowerCase() === "set-cookie"
        ? "openid=X1; Expires=Wed, 01 Jan 2031 00:00:00 GMT, accesstoken=Y1; Path=/"
        : null,
  }
  const jar = parseSetCookies(fake)
  assert.equal(jar.get("openid"), "X1")
  assert.equal(jar.get("accesstoken"), "Y1")
  assert.equal(parseSetCookies({ get: () => null }).size, 0)
  assert.equal(parseSetCookies({}).size, 0)
})

test("accountFromCookies: maps official cookie fields and flags", () => {
  const jar = new Map([
    ["openid", "0A1B2C3D4E5F60718293A4B5C6D7E8F9"],
    ["accesstoken", "TOKEN_abc"],
    ["refreshtoken", "REFRESH_def"],
    ["nickname", encodeURIComponent("阿明")],
    ["head_img_url", encodeURIComponent("https://thirdqq.qlogo.cn/abc/100")],
    ["access_token_expire_time", "1793000000"],
    ["logintype", "QC"],
    ["appid", "1903794758"],
    ["scope", "all"],
    ["is_locked", "0"],
  ])
  const acct = accountFromCookies(jar, { guid: GUID })
  assert.equal(acct.openid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
  assert.equal(acct.accessToken, "TOKEN_abc")
  assert.equal(acct.refreshToken, "REFRESH_def")
  assert.equal(acct.nickname, "阿明")
  assert.equal(acct.avatar, "https://thirdqq.qlogo.cn/abc/100")
  assert.equal(acct.loginType, "1")
  assert.equal(acct.expiresAt, 1_793_000_000_000)
  assert.equal(acct.guid, GUID)
  assert.equal(acct.appid, "1903794758")
  assert.equal(acct.scope, "all")
  assert.equal(acct.isLocked, undefined)
  assert.equal("is_locked" in acct, false)

  for (const flag of ["1", "true", "yes", "YES"]) {
    const locked = accountFromCookies(new Map([...jar, ["is_locked", flag]]), {})
    assert.equal(locked.isLocked, true, flag)
  }
  for (const flag of ["0", "false", "no", ""]) {
    assert.equal(accountFromCookies(new Map([...jar, ["is_locked", flag]]), {}).isLocked, undefined, flag)
  }
})

test("accountFromCookies: alternate access_token cookie, missing pieces, loginType fallbacks and TTL fallback", () => {
  assert.equal(accountFromCookies(new Map([["openid", "O"], ["access_token", "AT"]]), {}).accessToken, "AT")
  assert.equal(accountFromCookies(new Map([["waf_check", "1"]]), {}), null)
  assert.equal(accountFromCookies(new Map([["openid", "O"]]), {}), null)
  assert.equal(accountFromCookies(new Map([["accesstoken", "AT"]]), {}), null)
  assert.equal(accountFromCookies(new Map(), {}), null)

  const wxFallback = accountFromCookies(new Map([["openid", "O"], ["accesstoken", "AT"]]), { loginType: "WX" })
  assert.equal(wxFallback.loginType, "2")
  const qcFallback = accountFromCookies(new Map([["openid", "O"], ["accesstoken", "AT"]]), { loginType: "QC" })
  assert.equal(qcFallback.loginType, "1")
  const none = accountFromCookies(new Map([["openid", "O"], ["accesstoken", "AT"]]), {})
  assert.equal(none.loginType, "1")

  const before = Date.now()
  const wxTtl = accountFromCookies(new Map([["openid", "O"], ["accesstoken", "AT"]]), { loginType: "WX" })
  const qcTtl = accountFromCookies(new Map([["openid", "O"], ["accesstoken", "AT"]]), { loginType: "QC" })
  const after = Date.now()
  assert.ok(wxTtl.expiresAt >= before + WX_TTL_MS && wxTtl.expiresAt <= after + WX_TTL_MS)
  assert.ok(qcTtl.expiresAt >= before + DEFAULT_TTL_MS && qcTtl.expiresAt <= after + DEFAULT_TTL_MS)
})

test("exchangeCode: 302 + Set-Cookie success maps account and sends only code/login_type/state", async () => {
  const s = stubGlobalFetch(() => oauthOk302())
  try {
    const acct = await exchangeCode(CODE, "QC", GUID, "31.1177412")
    assert.equal(s.calls.length, 1)
    const { url, init } = s.calls[0]
    const u = new URL(url)
    assert.equal(`${u.origin}${u.pathname}`, `${BASE}${OAUTH_PATH}`)
    assert.equal(u.searchParams.get("login_type"), "QC")
    assert.equal(u.searchParams.get("code"), CODE)
    assert.equal(u.searchParams.get("state"), "31.1177412")
    assert.deepEqual([...u.searchParams.keys()].sort(), ["code", "login_type", "state"])
    assert.equal(init.method, "GET")
    assert.equal(init.redirect, "manual")
    assert.ok(init.signal instanceof AbortSignal)
    const h = new Headers(init.headers)
    assert.equal(h.get("ual-access-guid"), GUID)
    assert.equal(h.get("ual-access-signature"), null, "signature headers make the WAF return 400")
    assert.equal(h.get("ual-access-marvis-ext"), null)
    assert.match(h.get("user-agent"), /Marvis\//)
    assert.match(h.get("accept"), /text\/html/)

    assert.equal(acct.openid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
    assert.equal(acct.accessToken, "TOKEN_abc123")
    assert.equal(acct.refreshToken, "REFRESH_def456")
    assert.equal(acct.nickname, "阿明")
    assert.equal(acct.avatar, "https://thirdqq.qlogo.cn/abc/100")
    assert.equal(acct.loginType, "1")
    assert.equal(acct.expiresAt, 1_793_000_000_000)
    assert.equal(acct.appid, "1903794758")
    assert.equal(acct.scope, "all")
    assert.equal(acct.guid, GUID)
    assert.equal(acct.isLocked, undefined)
  } finally {
    s.restore()
  }
})

test("exchangeCode: state omitted from request when not provided; WX cookie login type maps to 2", async () => {
  const s = stubGlobalFetch(() => oauthOk302({ loginType: "WX", nickname: "wx" }))
  try {
    const acct = await exchangeCode(CODE, "WX", GUID)
    const u = new URL(s.calls[0].url)
    assert.deepEqual([...u.searchParams.keys()].sort(), ["code", "login_type"])
    assert.equal(acct.loginType, "2")
    assert.equal(acct.guid, GUID)
    assert.equal(acct.nickname, "wx")
  } finally {
    s.restore()
  }
})

test("exchangeCode: legacy 200 JSON user_info, data envelope and flat JSON shapes", async () => {
  const payloads = [
    [
      {
        code: 0,
        user_info: {
          openid: "FEDCBA9876543210FEDCBA9876543210",
          access_token: "JSON_TOKEN",
          refresh_token: "JSON_REFRESH",
          nick_name: "小明",
          head_img_url: "https://thirdqq.qlogo.cn/json/100",
          access_token_expire_time: 1_793_000_000,
          login_type: "WX",
        },
      },
      {
        openid: "FEDCBA9876543210FEDCBA9876543210",
        accessToken: "JSON_TOKEN",
        refreshToken: "JSON_REFRESH",
        nickname: "小明",
        avatar: "https://thirdqq.qlogo.cn/json/100",
        loginType: "2",
        expiresAt: 1_793_000_000_000,
      },
    ],
    [
      { code: 0, data: { openId: "AAAABBBBCCCCDDDD", accessToken: "DATA_TOKEN", login_type: "QC" } },
      { openid: "AAAABBBBCCCCDDDD", accessToken: "DATA_TOKEN", loginType: "1" },
    ],
    [
      { openid: "AAAABBBBCCCCDDDD", access_token: "FLAT_TOKEN" },
      { openid: "AAAABBBBCCCCDDDD", accessToken: "FLAT_TOKEN", loginType: "1" },
    ],
  ]
  for (const [payload, expected] of payloads) {
    const s = stubGlobalFetch(() => jsonResponse(payload))
    try {
      const acct = await exchangeCode(CODE, "WX", GUID)
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(acct[key], value, `${key} for ${JSON.stringify(payload)}`)
      }
      assert.equal(acct.guid, GUID)
    } finally {
      s.restore()
    }
  }
})

test("exchangeCode: -109 and -107 carry distinct actionable hints", async () => {
  let s = stubGlobalFetch(() => jsonResponse({ code: -109, msg: "params invalid" }))
  try {
    await assert.rejects(
      () => exchangeCode(CODE, "QC", GUID),
      (err) => {
        assert.match(err.message, /code=-109/)
        assert.match(err.message, /RC_PARAMS_INVALID/)
        assert.match(err.message, /参数检查未通过/)
        assert.match(err.message, /Ual-Access-Guid/)
        assert.doesNotMatch(err.message, /授权码无效|密码|账号错/)
        return true
      },
    )
  } finally {
    s.restore()
  }
  s = stubGlobalFetch(() => jsonResponse({ code: -107, msg: "auth failed" }))
  try {
    await assert.rejects(
      () => exchangeCode(CODE, "QC", GUID),
      (err) => {
        assert.match(err.message, /code=-107/)
        assert.match(err.message, /参数已通过/)
        assert.match(err.message, /code 无效|已过期|已被消费/)
        assert.doesNotMatch(err.message, /RC_PARAMS_INVALID/)
        assert.doesNotMatch(err.message, /密码错误|账号错/)
        return true
      },
    )
  } finally {
    s.restore()
  }
})

test("exchangeCode: other business error code keeps code in message; tokens with non-zero code still error", async () => {
  const s = stubGlobalFetch(() => jsonResponse({ code: -7, msg: "other failure" }))
  try {
    await assert.rejects(() => exchangeCode(CODE, "QC", GUID), /登录失败（code=-7）：other failure/)
  } finally {
    s.restore()
  }
  const s2 = stubGlobalFetch(() =>
    jsonResponse({ code: -7, msg: "biz fail", user_info: { openid: "OID", access_token: "AT" } }),
  )
  try {
    await assert.rejects(() => exchangeCode(CODE, "QC", GUID), /code=-7/)
  } finally {
    s2.restore()
  }
})

test("exchangeCode: 302 without login cookies reports status and Location", async () => {
  const headers = new Headers()
  headers.append("set-cookie", "waf_check=1; Path=/")
  headers.set("location", "https://yybadaccess.3g.qq.com/risk")
  const s = stubGlobalFetch(() => new Response(null, { status: 302, headers }))
  try {
    await assert.rejects(
      () => exchangeCode(CODE, "QC", GUID),
      (err) => {
        assert.match(err.message, /302/)
        assert.match(err.message, /没有下发登录 Cookie/)
        assert.match(err.message, /\/risk/)
        return true
      },
    )
  } finally {
    s.restore()
  }
})

test("exchangeCode: missing guid or code fails locally without a request", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    await assert.rejects(
      () => exchangeCode(CODE, "QC", undefined),
      (err) => /Ual-Access-Guid/.test(err.message) && /-109/.test(err.message),
    )
    await assert.rejects(() => exchangeCode("", "QC", GUID), /没有授权码/)
    await assert.rejects(() => exchangeCode(undefined, "QC", GUID), /没有授权码/)
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("exchangeCode: non-JSON, non-3xx response rejects with status and preview", async () => {
  const s = stubGlobalFetch(() => new Response("<html>bad gateway</html>", { status: 502 }))
  try {
    await assert.rejects(
      () => exchangeCode(CODE, "QC", GUID),
      (err) => /既不是 302 \+ Cookie 也不是 JSON（HTTP 502）/.test(err.message) && /<html>bad gateway/.test(err.message),
    )
  } finally {
    s.restore()
  }
})

test("parseCallback: URL code exchange keeps callback state and supplied guid", async () => {
  const s = stubGlobalFetch(() => oauthOk302())
  try {
    const cb = `${BASE}${OAUTH_PATH}?code=${CODE}&state=31.1177412`
    const acct = await parseCallback(cb, "", { loginType: "QC", guid: GUID })
    assert.equal(s.calls.length, 1)
    const { url, init } = s.calls[0]
    const u = new URL(url)
    assert.equal(u.searchParams.get("state"), "31.1177412")
    assert.equal(u.searchParams.get("code"), CODE)
    assert.equal(u.searchParams.get("login_type"), "QC")
    assert.equal(new Headers(init.headers).get("ual-access-guid"), GUID)
    assert.equal(init.redirect, "manual")
    assert.equal(acct.openid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
    assert.equal(acct.guid, GUID)
  } finally {
    s.restore()
  }
})

test("parseCallback: WeChat state doubles as guid when opts.guid is omitted", async () => {
  const s = stubGlobalFetch(() => oauthOk302({ loginType: "WX" }))
  try {
    const cb = `${BASE}${OAUTH_PATH}?code=${CODE}&state=${GUID}`
    const acct = await parseCallback(cb, "", { loginType: "WX" })
    assert.equal(new Headers(s.calls[0].init.headers).get("ual-access-guid"), GUID)
    assert.equal(acct.loginType, "2")
    assert.equal(acct.guid, GUID)
  } finally {
    s.restore()
  }
})

test("parseCallback: QQ without state falls back to opts.state and default device guid", async () => {
  const s = stubGlobalFetch(() => oauthOk302())
  try {
    const cb = `${BASE}${OAUTH_PATH}?code=${CODE}`
    const acct = await parseCallback(cb, "", { loginType: "QC", state: "7.5" })
    const u = new URL(s.calls[0].url)
    assert.equal(u.searchParams.get("state"), "7.5")
    const guid = new Headers(s.calls[0].init.headers).get("ual-access-guid")
    assert.match(guid, /^[0-9a-f]{32}$/)
    assert.equal(acct.guid, guid)
  } finally {
    s.restore()
  }
})

test("parseCallback: JSON body is accepted directly without a code exchange", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    const body = `  {\n  "code": 0,\n  "user_info": { "openid": "0123456789ABCDEF", "access_token": "BODY_TOKEN", "login_type": "QC" }\n}\n`
    const acct = await parseCallback(
      `${BASE}${OAUTH_PATH}?code=${CODE}&state=3.5`,
      body,
      { loginType: "QC", guid: GUID },
    )
    assert.equal(s.calls.length, 0)
    assert.equal(acct.accessToken, "BODY_TOKEN")
    assert.equal(acct.openid, "0123456789ABCDEF")
    assert.equal(acct.guid, GUID)
    assert.equal(acct.loginType, "1")
  } finally {
    s.restore()
  }
})

test("parseCallback: JSON body with non-zero business code rejects before any exchange", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    await assert.rejects(
      () =>
        parseCallback(`${BASE}${OAUTH_PATH}?code=${CODE}`, '{"code":-107,"msg":"bad code"}', {
          loginType: "QC",
          guid: GUID,
        }),
      /登录失败（code=-107）：bad code/,
    )
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("parseCallback: callback URL without code and empty body fails locally", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    await assert.rejects(
      () => parseCallback(`${BASE}${OAUTH_PATH}?state=1.5`, "", { loginType: "QC", guid: GUID }),
      /没能从回调地址里取出授权码/,
    )
    await assert.rejects(() => parseCallback("", undefined, {}), /没能从回调地址里取出授权码/)
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("parseCallback: non-JSON body still proceeds to code exchange", async () => {
  const s = stubGlobalFetch(() => oauthOk302())
  try {
    const cb = `${BASE}${OAUTH_PATH}?code=${CODE}&state=9.5`
    const acct = await parseCallback(cb, "<html>callback page</html>", { loginType: "QC", guid: GUID })
    assert.equal(s.calls.length, 1)
    assert.equal(acct.openid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
  } finally {
    s.restore()
  }
})
