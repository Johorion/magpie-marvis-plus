// Refresh hook: endpoint, signed business headers, merge semantics, fatal codes, concurrency.

import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import { refreshHook } from "../../src/marvis/refresh.mjs"
import { BASE, BROWSER_UA, REFRESH_PATH, ACCESS_KEY, BUSINESS_ID } from "../../src/marvis/catalog.mjs"
import { stubGlobalFetch, jsonResponse } from "../fixtures/helpers.mjs"

let seq = 0
function nextOpenid() {
  seq += 1
  return `OID_TEST_${seq}_${Date.now()}`
}

function account(over = {}) {
  const meta = { openid: nextOpenid(), guid: "0".repeat(32), loginType: "2", nickname: "旧昵称", ...(over.metadata ?? {}) }
  return {
    access: "mv_OLD",
    refresh: "RT_OLD",
    metadata: meta,
    ...over,
    ...(over.metadata ? { metadata: meta } : {}),
  }
}

function refreshResponse(userInfo, extra = {}) {
  return jsonResponse({ code: 0, msg: "RC_SUCCESS", user_info: userInfo, ...extra })
}

function profileResponse(nickname, avatar = "") {
  return jsonResponse({ ret: 0, nick_name: nickname, head_img_url: avatar })
}

function routeFetch({ refresh, profile }) {
  return (url, init) => {
    if (url.includes(REFRESH_PATH)) return typeof refresh === "function" ? refresh(url, init) : refresh
    if (url.includes("marvis_get_user_info")) return typeof profile === "function" ? profile(url, init) : profile
    return new Response("not found", { status: 404 })
  }
}

const hook = refreshHook()

test("missing refresh token returns {} without any request", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("must not fetch")
  })
  try {
    const out = await hook(account({ refresh: "", metadata: { openid: nextOpenid() } }))
    assert.deepEqual(out, {})
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("accepts both account-object and getter call shapes", async () => {
  for (const makeArg of [(a) => a, (a) => async () => a]) {
    const acct = account({ refresh: "RT_sig", metadata: { openid: nextOpenid() } })
    const s = stubGlobalFetch(() => jsonResponse({ code: -107, msg: "auth failed" }))
    try {
      await assert.rejects(
        () => hook(makeArg(acct), { id: "marvis" }),
        (err) => {
          assert.ok(!/getAuth is not a function/.test(err.message))
          assert.match(err.message, /code=-107/)
          return true
        },
      )
      assert.equal(s.calls.length, 1)
    } finally {
      s.restore()
    }
  }
})

test("POST /marvis_client_login/marvis_refresh_token with signed headers and userInfo body", async () => {
  const acct = account({
    access: "mv_OLD",
    refresh: "RT_OLD",
    metadata: { openid: nextOpenid(), guid: "g".repeat(32), loginType: "2", nickname: "旧昵称", extra: "keep" },
  })
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => refreshResponse({ access_token: "mv_NEW", refresh_token: "", expires_in: "7200" }),
      profile: () => profileResponse("新昵称", "https://img.example/x.png"),
    }),
  )
  try {
    const before = Date.now()
    const out = await hook(acct)
    const after = Date.now()
    assert.equal(s.calls.length, 2, "one refresh + one profile lookup")
    const [refreshCall, profileCall] = s.calls
    assert.equal(refreshCall.url, `${BASE}${REFRESH_PATH}`)
    assert.equal(refreshCall.init.method, "POST")
    assert.ok(refreshCall.init.signal instanceof AbortSignal)
    const body = JSON.parse(refreshCall.init.body)
    assert.deepEqual(body, {
      userInfo: {
        openId: acct.metadata.openid,
        refreshToken: "RT_OLD",
        accessToken: "mv_OLD",
        loginType: "Marvis",
      },
    })
    const h = refreshCall.init.headers
    assert.equal(h.Accept, "*/*")
    assert.equal(h["Content-Type"], "application/json; charset=utf-8")
    assert.equal(h["User-Agent"], BROWSER_UA)
    assert.equal(h["Ual-Access-Businessid"], BUSINESS_ID)
    assert.equal(h["Ual-Access-Openid"], acct.metadata.openid)
    assert.equal(h["Ual-Access-Guid"], "g".repeat(32))
    assert.equal(h["Ual-Access-Access-Token"], "mv_OLD")
    assert.equal(h["Ual-Access-Login-Type"], "2")
    assert.match(h["Ual-Access-Timestamp"], /^\d+$/)
    assert.match(h["Ual-Access-Nonce"], /^\d{4}$/)
    const expectedSig = createHash("md5")
      .update(refreshCall.init.body + h["Ual-Access-Timestamp"] + ACCESS_KEY + h["Ual-Access-Nonce"])
      .digest("hex")
    assert.equal(h["Ual-Access-Signature"], expectedSig)
    assert.equal(h["Ual-Access-MarvisExt"], undefined, "model gateway headers must not leak into business calls")

    assert.match(profileCall.url, /marvis_get_user_info/)
    assert.equal(out.access, "mv_NEW")
    assert.equal(out.refresh, "RT_OLD", "empty refresh_token must not overwrite the old one")
    assert.ok(out.expires >= before + 7_200_000 && out.expires <= after + 7_200_000)
    assert.equal(out.accountId, "微信·新昵称")
    assert.equal(out.avatar, "https://img.example/x.png")
    assert.deepEqual(out.metadata, {
      openid: acct.metadata.openid,
      guid: "g".repeat(32),
      loginType: "2",
      nickname: "新昵称",
      extra: "keep",
    })
    assert.equal(out.metadata.extra, "keep")
  } finally {
    s.restore()
  }
})

test("new refresh_token from response replaces the old one; profile failure falls back to metadata nickname", async () => {
  const acct = account({
    access: "mv_1",
    refresh: "RT_OLD",
    metadata: { openid: nextOpenid(), guid: "1".repeat(32), loginType: "1", nickname: "元昵称" },
  })
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => refreshResponse({ access_token: "mv_2", refresh_token: "RT_NEW", expires_in: 3600 }),
      profile: () => jsonResponse({ ret: -1 }),
    }),
  )
  try {
    const out = await hook(acct)
    assert.equal(out.refresh, "RT_NEW")
    assert.equal(out.access, "mv_2")
    assert.equal(out.accountId, "QQ·元昵称", "profile failure falls back to existing nickname label")
    assert.equal(out.avatar, undefined)
    assert.equal(out.metadata.nickname, "元昵称")
    assert.equal(out.metadata.openid, acct.metadata.openid)
  } finally {
    s.restore()
  }
})

test("profile lookup network failure does not fail refresh; missing nickname yields no accountId", async () => {
  const acct = {
    access: "mv_1",
    refresh: "RT_9",
    metadata: { openid: nextOpenid(), guid: "2".repeat(32), loginType: "2" },
  }
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => refreshResponse({ access_token: "mv_9", refresh_token: "RT_10", expires_in: 7200 }),
      profile: () => Promise.reject(new TypeError("network down")),
    }),
  )
  try {
    const out = await hook(acct)
    assert.equal(out.access, "mv_9")
    assert.equal(out.refresh, "RT_10")
    assert.equal(out.accountId, undefined)
    assert.equal(out.avatar, undefined)
    assert.deepEqual(out.metadata, acct.metadata)
  } finally {
    s.restore()
  }
})

test("accepts data envelope as alternative to user_info and numeric expires_in", async () => {
  const acct = account({ metadata: { openid: nextOpenid() } })
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => jsonResponse({ code: 0, msg: "ok", data: { access_token: "mv_data", refresh_token: "RT_D", expires_in: 60 } }),
      profile: () => jsonResponse({ ret: -1 }),
    }),
  )
  try {
    const before = Date.now()
    const out = await hook(acct)
    assert.equal(out.access, "mv_data")
    assert.equal(out.refresh, "RT_D")
    assert.ok(out.expires >= before + 60_000 && out.expires <= Date.now() + 60_000)
  } finally {
    s.restore()
  }
})

test("fatal codes -107 and -101 mark signIn expired; -109, -7, -5 do not", async () => {
  const cases = [
    [-107, true],
    [-101, true],
    [-109, false],
    [-7, false],
    [-5, false],
  ]
  for (const [code, fatal] of cases) {
    const acct = account({
      access: "a",
      refresh: `RT_${code}_${seq}`,
      metadata: { openid: nextOpenid(), guid: "3".repeat(32), loginType: "2" },
    })
    const s = stubGlobalFetch(() => jsonResponse({ code, msg: `err${code}` }))
    try {
      await assert.rejects(
        () => hook(acct),
        (err) => {
          assert.equal(err.signIn === "expired", fatal, `code=${code} signIn`)
          assert.match(err.message, new RegExp(`code=${code}`))
          assert.match(err.message, new RegExp(`err${code}`))
          return true
        },
      )
      assert.equal(s.calls.length, 1)
    } finally {
      s.restore()
    }
  }
})

test("missing access token or non-zero business code rejects with code in message", async () => {
  for (const [payload, pattern] of [
    [{ code: 0, msg: "no token", user_info: {} }, /code=0/],
    [{ code: -101, msg: "expired", user_info: { access_token: "" } }, /code=-101/],
    [{ code: 7, msg: "other", user_info: { access_token: "mv_x" } }, /code=7/],
    [{ msg: "no code field" }, /code=\?/],
  ]) {
    const acct = account({ metadata: { openid: nextOpenid() } })
    const s = stubGlobalFetch(() => jsonResponse(payload))
    try {
      await assert.rejects(() => hook(acct), pattern)
    } finally {
      s.restore()
    }
  }
})

test("non-JSON response rejects with status in message", async () => {
  const acct = account({ metadata: { openid: nextOpenid() } })
  const s = stubGlobalFetch(() => new Response("<html>502</html>", { status: 502 }))
  try {
    await assert.rejects(() => hook(acct), /不是 JSON（502）/)
  } finally {
    s.restore()
  }
})

test("network failure rejects with a readable refresh error", async () => {
  const acct = account({ metadata: { openid: nextOpenid() } })
  const s = stubGlobalFetch(() => Promise.reject(new TypeError("fetch failed")))
  try {
    await assert.rejects(() => hook(acct), /续期请求发不出去/)
  } finally {
    s.restore()
  }
})

test("concurrent refreshes for the same account make one upstream request", async () => {
  const acct = account({
    access: "mv_C",
    refresh: "RT_C",
    metadata: { openid: nextOpenid(), guid: "c".repeat(32), loginType: "1", nickname: "并发" },
  })
  let releaseRefresh
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve
  })
  let refreshCalls = 0
  let profileCalls = 0
  const s = stubGlobalFetch(
    routeFetch({
      refresh: async () => {
        refreshCalls += 1
        await gate
        return refreshResponse({ access_token: "mv_C2", refresh_token: "RT_C2", expires_in: 7200 })
      },
      profile: () => {
        profileCalls += 1
        return profileResponse("并发", "")
      },
    }),
  )
  try {
    const p1 = hook(acct)
    const p2 = hook(acct)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(refreshCalls, 1, "both callers joined the same in-flight refresh")
    releaseRefresh()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(refreshCalls, 1)
    assert.equal(profileCalls, 1)
    assert.equal(r1.access, "mv_C2")
    assert.equal(r2.access, "mv_C2")
    assert.equal(r1, r2, "both callers received the same result object")
  } finally {
    s.restore()
  }
})

test("successful refresh is replayed briefly for the same key without another upstream call", async () => {
  const acct = account({
    access: "mv_R",
    refresh: "RT_R",
    metadata: { openid: nextOpenid(), guid: "d".repeat(32), loginType: "1", nickname: "回放" },
  })
  let refreshCalls = 0
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => {
        refreshCalls += 1
        return refreshResponse({ access_token: "mv_R2", refresh_token: "RT_R2", expires_in: 7200 })
      },
      profile: () => jsonResponse({ ret: -1 }),
    }),
  )
  try {
    const first = await hook(acct)
    const second = await hook(acct)
    assert.equal(refreshCalls, 1)
    assert.deepEqual(second, first)
  } finally {
    s.restore()
  }
})

test("different accounts refresh independently", async () => {
  const a1 = account({ metadata: { openid: nextOpenid() } })
  const a2 = account({ metadata: { openid: nextOpenid() } })
  let calls = 0
  const s = stubGlobalFetch(
    routeFetch({
      refresh: () => {
        calls += 1
        return refreshResponse({ access_token: `mv_${calls}`, refresh_token: `RT_${calls}`, expires_in: 7200 })
      },
      profile: () => jsonResponse({ ret: -1 }),
    }),
  )
  try {
    const [r1, r2] = await Promise.all([hook(a1), hook(a2)])
    assert.equal(calls, 2)
    assert.equal(r1.access, "mv_1")
    assert.equal(r2.access, "mv_2")
  } finally {
    s.restore()
  }
})
