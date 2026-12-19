// Account display-name helpers and user profile lookup (all network mocked).

import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  maskPhone,
  looksLikeIdentifier,
  accountLabelOf,
  resolveAccountLabel,
  resolveAccount,
} from "../../src/marvis/account-name.mjs"
import {
  platformLabel,
  accountLabel,
  fetchUserProfile,
} from "../../src/marvis/profile.mjs"
import { ACCESS_KEY, BASE, BUSINESS_ID } from "../../src/marvis/catalog.mjs"
import { stubGlobalFetch } from "../fixtures/helpers.mjs"

const ACCT = Object.freeze({
  openid: "0123456789abcdef0123456789abcdef",
  accessToken: "mv_test_offline_only",
  refreshToken: "rt_test_offline_only",
  guid: "0123456789abcdef0123456789abcdef",
  loginType: "1",
})

test("platformLabel maps login types to QQ / 微信", () => {
  for (const v of ["2", "WX", "wx", "WXAPP"]) assert.equal(platformLabel(v), "微信", String(v))
  for (const v of ["1", "QC", "qc", "", undefined, null, "other"]) assert.equal(platformLabel(v), "QQ", String(v))
})

test("accountLabel prefixes platform only when a nickname exists", () => {
  assert.equal(accountLabel("测试昵称", "1"), "QQ·测试昵称")
  assert.equal(accountLabel("测试昵称", "WX"), "微信·测试昵称")
  assert.equal(accountLabel("  小明  ", "2"), "微信·小明")
  assert.equal(accountLabel("", "1"), "")
  assert.equal(accountLabel("   ", "1"), "")
  assert.equal(accountLabel(undefined, "1"), "")
  assert.equal(accountLabel(null, "2"), "")
})

test("maskPhone masks mainland numbers and accepts common prefixes / pre-masked input", () => {
  assert.equal(maskPhone("13800138000"), "138****8000")
  assert.equal(maskPhone("+86 138 0013 8000"), "138****8000")
  assert.equal(maskPhone("86 138 0013 8000"), "138****8000")
  assert.equal(maskPhone("0086 13800138000"), "138****8000")
  assert.equal(maskPhone("138-0013-8000"), "138****8000")
  assert.equal(maskPhone("138****8000"), "138****8000")
  assert.equal(maskPhone("1380013800"), "", "too short")
  assert.equal(maskPhone(""), "")
  assert.equal(maskPhone(undefined), "")
  assert.equal(maskPhone("0086138001380"), "", "0086 prefixed but not 15 digits")
})

test("looksLikeIdentifier detects internal identifiers but not display names", () => {
  for (const id of [
    "iam::12345",
    "urn:tencent:foo",
    "urn:foo",
    "hw12345678",
    "123e4567-e89b-12d3-a456-426614174000",
    "0123456789abcdef",
    "ABCDEF0123456789ABCDEF",
  ]) {
    assert.equal(looksLikeIdentifier(id), true, id)
  }
  for (const name of ["", "  ", "小明", "alice", "user_name", "abc123", "hw12", "1234567890abc"]) {
    assert.equal(looksLikeIdentifier(name), false, name)
  }
})

test("accountLabelOf picks mobile with masking, then email, then safe id", () => {
  assert.equal(
    accountLabelOf({ maskedMobile: "138****8000", email: "a@b.c", userId: "u1" }),
    "138****8000",
  )
  assert.equal(
    accountLabelOf({ phone: "+86 13800138000", email: "a@b.c", userId: "u1" }),
    "138****8000",
  )
  assert.equal(
    accountLabelOf({ phone: "bad", email: "a@b.c", userId: "u1" }),
    "a@b.c",
    "unmaskable phone falls through to email",
  )
  assert.equal(accountLabelOf({ desensitizedEmail: "x***@qq.com", userId: "u1" }), "x***@qq.com")
  assert.equal(accountLabelOf({ userId: "alice" }), "alice")
  assert.equal(accountLabelOf({ userId: "iam::12345" }), "", "identifier is not shown")
  assert.equal(accountLabelOf({ userId: "iam::12345" }, { allowId: true }), "iam::12345")
  assert.equal(accountLabelOf({ name: "  bob  " }), "bob")
  assert.equal(accountLabelOf({ phone: "+86 13800138000" }, { mask: false }), "13800138000")
  assert.equal(accountLabelOf({}, {}), "")
  assert.equal(accountLabelOf(null), "")
  assert.equal(accountLabelOf("not object"), "")
})

test("accountLabelOf honors custom key lists", () => {
  assert.equal(accountLabelOf({ myPhone: "13900139000" }, { mobile: ["myPhone"] }), "139****9000")
  assert.equal(accountLabelOf({ myMail: "m@x.y", email: [] }), "")
  assert.equal(accountLabelOf({ mail: "m@x.y" }, { email: ["mail"] }), "m@x.y")
})

test("resolveAccountLabel calls the fetcher and swallows failures with a log line", async () => {
  const logs = []
  assert.equal(
    await resolveAccountLabel(async (cred) => {
      assert.equal(cred, "cred-1")
      return { maskedMobile: "138****8000" }
    }, "cred-1", (m) => logs.push(m)),
    "138****8000",
  )
  assert.equal(logs.length, 0)
  assert.equal(
    await resolveAccountLabel(async () => {
      throw new Error("boom")
    }, "cred-2", (m) => logs.push(m)),
    "",
  )
  assert.equal(logs.length, 1)
  assert.match(logs[0], /拿不到账号信息/)
  assert.match(logs[0], /boom/)
})

test("resolveAccount returns display accountId plus identity uid", () => {
  assert.deepEqual(resolveAccount({ phone: "13800138000", name: "小明", urn: "openid-1" }), {
    accountId: "138****8000",
    uid: "openid-1",
  })
  assert.deepEqual(resolveAccount({ phone: "", name: "小明", urn: "openid-1" }), {
    accountId: "小明",
    uid: "openid-1",
  })
  assert.deepEqual(resolveAccount({ name: "iam::12345", urn: "openid-1" }), { uid: "openid-1" })
  assert.deepEqual(resolveAccount({}), {})
  assert.deepEqual(resolveAccount(), {})
  assert.deepEqual(resolveAccount({ phone: "bad", name: "  bob  ", urn: "  u  " }), {
    accountId: "bob",
    uid: "u",
  })
})

test("fetchUserProfile: signed POST shape, decoded nickname/avatar and headers", async () => {
  const s = stubGlobalFetch(
    () =>
      new Response(
        JSON.stringify({
          ret: 0,
          nick_name: encodeURIComponent("测试昵称"),
          head_img_url: encodeURIComponent("https://example.test/a.png"),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const profile = await fetchUserProfile(ACCT)
    assert.deepEqual(profile, { nickname: "测试昵称", avatar: "https://example.test/a.png" })
    assert.equal(s.calls.length, 1)
    const { url, init } = s.calls[0]
    assert.equal(url, `${BASE}/marvis_client/marvis_get_user_info`)
    assert.equal(init.method, "POST")
    assert.ok(init.signal instanceof AbortSignal)
    assert.equal(init.headers["content-type"], "application/json")
    assert.equal(init.headers.Accept, "application/json")
    assert.equal(init.headers["Ual-Access-Businessid"], BUSINESS_ID)
    assert.match(init.headers["Ual-Access-Timestamp"], /^\d+$/)
    assert.match(init.headers["Ual-Access-Nonce"], /^\d{4}$/)
    const expectedSig = createHash("md5")
      .update(init.body + init.headers["Ual-Access-Timestamp"] + ACCESS_KEY + init.headers["Ual-Access-Nonce"])
      .digest("hex")
    assert.equal(init.headers["Ual-Access-Signature"], expectedSig)
    assert.equal(init.headers["Ual-Access-Access-Token"], undefined, "profile POST must not carry token header")
    const body = JSON.parse(init.body)
    assert.deepEqual(body, {
      userInfo: {
        openId: ACCT.openid,
        accessToken: ACCT.accessToken,
        refreshToken: ACCT.refreshToken,
        loginType: "QC",
        guid: ACCT.guid,
      },
    })
  } finally {
    s.restore()
  }
})

test("fetchUserProfile: loginType mapping uses WX for 2/WX and option overrides account", async () => {
  for (const [acctOver, opts, expected] of [
    [{ loginType: "2" }, {}, "WX"],
    [{ loginType: "WX" }, {}, "WX"],
    [{ loginType: "1" }, { loginType: "WX" }, "WX"],
    [{ loginType: "WX" }, { loginType: "QC" }, "QC"],
  ]) {
    const s = stubGlobalFetch(() => new Response(JSON.stringify({ ret: 0, nick_name: "n" }), { status: 200 }))
    try {
      await fetchUserProfile({ ...ACCT, ...acctOver }, opts)
      const body = JSON.parse(s.calls[0].init.body)
      assert.equal(body.userInfo.loginType, expected)
    } finally {
      s.restore()
    }
  }
})

test("fetchUserProfile: missing avatar is omitted, not invented", async () => {
  for (const payload of [{ ret: 0, nick_name: "n" }, { ret: 0, nick_name: "n", head_img_url: "" }]) {
    const s = stubGlobalFetch(() => new Response(JSON.stringify(payload), { status: 200 }))
    try {
      assert.deepEqual(await fetchUserProfile(ACCT), { nickname: "n" })
    } finally {
      s.restore()
    }
  }
})

test("fetchUserProfile: non-zero ret, empty nickname, invalid JSON and network errors return null", async () => {
  const handlers = [
    () => new Response(JSON.stringify({ ret: -107, nick_name: "x" }), { status: 200 }),
    () => new Response(JSON.stringify({ ret: 0, nick_name: "" }), { status: 200 }),
    () => new Response(JSON.stringify({ ret: 0 }), { status: 200 }),
    () => new Response("<html>", { status: 200 }),
    () => Promise.reject(new TypeError("fetch failed")),
  ]
  for (const handler of handlers) {
    const s = stubGlobalFetch(handler)
    try {
      assert.equal(await fetchUserProfile(ACCT), null)
    } finally {
      s.restore()
    }
  }
})

test("fetchUserProfile: missing openid / token / guid returns null without a request", async () => {
  const s = stubGlobalFetch(() => new Response("{}"))
  try {
    for (const acct of [
      {},
      null,
      { ...ACCT, openid: "" },
      { ...ACCT, accessToken: "" },
      { ...ACCT, guid: "" },
    ]) {
      assert.equal(await fetchUserProfile(acct), null)
    }
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})
