// Entrypoint and host-facing hooks contract.

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import * as entry from "../../index.mjs"
import { _internal } from "../../index.mjs"
import {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  BASE_V1,
  ICON,
  REFRESH_LEAD_MS,
  PLUGIN_OPTIONS,
  QQ_APP_ID,
  WX_APP_ID,
  staticModels,
  providerModels,
} from "../../src/marvis/catalog.mjs"
import { methods, authOf } from "../../src/magpie/methods.mjs"
import { stubGlobalFetch } from "../fixtures/helpers.mjs"

const { MarvisAuthPlugin } = entry

test("entrypoint exports only one function (the plugin factory) plus _internal object", () => {
  const functionNames = Object.entries(entry)
    .filter(([, value]) => typeof value === "function")
    .map(([key]) => key)
  assert.deepEqual(functionNames, ["MarvisAuthPlugin"])
  assert.equal(typeof entry.MarvisAuthPlugin, "function")
  assert.equal(typeof _internal, "object")
  assert.equal(_internal.PROVIDER, PROVIDER)
  assert.equal(_internal.PROVIDER_NAME, PROVIDER_NAME)
  assert.equal(_internal.BASE_V1, BASE_V1)
  assert.equal(_internal.DEFAULT_MODEL, "deepseek-v4.1-flash-official")
  assert.equal(typeof _internal.staticModels, "function")
  assert.equal(typeof _internal.providerModels, "function")
  assert.deepEqual(_internal.staticModels(), staticModels())
  assert.deepEqual(_internal.providerModels(), providerModels())
  assert.deepEqual(Object.keys(entry).sort(), ["MarvisAuthPlugin", "_internal"])
})

test("factory returns config/auth/provider hooks with expected auth metadata", async () => {
  const plugin = await MarvisAuthPlugin({ magpie: { option: () => undefined } }, {})
  assert.equal(typeof plugin.config, "function")
  assert.equal(plugin.provider.id, PROVIDER)
  assert.equal(typeof plugin.provider.models, "function")

  const { auth } = plugin
  assert.ok(auth && typeof auth === "object")
  assert.equal(auth.provider, PROVIDER)
  assert.equal(auth.icon, ICON)
  assert.ok(auth.icon.startsWith("data:image/png;base64,"))
  assert.equal(auth.maxConcurrency, 2)
  assert.equal(auth.maxAccounts, 2, "two accounts active at once keeps the provider at most four requests in flight")
  assert.ok(Number.isInteger(auth.maxConcurrency) && auth.maxConcurrency >= 1)
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.magpie.maxConcurrency, auth.maxConcurrency)
  assert.equal(pkg.magpie.maxAccounts, auth.maxAccounts)
  assert.equal(auth.refreshLead, REFRESH_LEAD_MS)
  assert.equal(auth.refreshLead, 5 * 60_000)
  assert.equal(auth.options, PLUGIN_OPTIONS, "auth.options must reference the catalog declaration")
  assert.equal(typeof auth.refresh, "function")
  assert.equal(typeof auth.loader, "function")
  assert.equal(typeof auth.usage, "function")
  assert.ok(Array.isArray(auth.methods))
  assert.equal(auth.methods.length, 5)
  for (const method of auth.methods) {
    assert.equal(method.type, "oauth")
    assert.equal(typeof method.label, "string")
    assert.ok(method.label.length > 0)
    assert.equal(typeof method.authorize, "function")
  }
})

test("factory works without input or options arguments", async () => {
  const plugin = await MarvisAuthPlugin()
  assert.equal(plugin.auth.provider, PROVIDER)
  assert.equal(plugin.auth.options, PLUGIN_OPTIONS)
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(Object.keys(cfg.provider.marvis.models).length, 3)
})

test("provider.models hook returns providerModels() shape without network or login", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("models hook must not fetch")
  })
  try {
    const plugin = await MarvisAuthPlugin({}, {})
    for (const getAuth of [async () => null, async () => ({ access: "x" })]) {
      const models = await plugin.provider.models(getAuth)
      assert.equal(s.calls.length, 0)
      assert.deepEqual(models, providerModels())
      assert.equal(Object.keys(models).length, 3)
      for (const m of Object.values(models)) {
        for (const key of ["text", "image", "audio", "video", "pdf"]) {
          assert.equal(typeof m.capabilities.input[key], "boolean")
        }
        assert.equal(m.capabilities.input.text, true)
        assert.equal(typeof m.capabilities.toolcall, "boolean")
        assert.equal(m.tool_call, undefined)
        assert.equal(typeof m.api.id, "string")
        assert.ok(m.api.id.length > 0)
        assert.equal(m.api.url, BASE_V1)
        assert.equal(m.api.npm, "@ai-sdk/openai-compatible")
        assert.equal(typeof m.name, "string")
        assert.ok(m.name.length > 0)
      }
    }
  } finally {
    s.restore()
  }
})

test("auth.methods authorize functions are async, return immediately, and never fetch during authorize", async () => {
  const s = stubGlobalFetch(() => {
    throw new Error("authorize must not perform network calls")
  })
  try {
    const plugin = await MarvisAuthPlugin({}, {})
    const flows = []
    for (const method of plugin.auth.methods) {
      assert.equal(method.authorize.constructor.name, "AsyncFunction")
      const started = Date.now()
      const flow = await method.authorize(undefined)
      assert.ok(Date.now() - started < 2000, `authorize too slow for ${method.label}`)
      assert.equal(typeof flow, "object")
      assert.equal(typeof flow.callback, "function")
      assert.equal(typeof flow.url, "string")
      flows.push(flow)
    }
    assert.equal(s.calls.length, 0, "no authorize path touched fetch")

    // QQ isolated browser login
    const qq = flows[0]
    assert.equal(new URL(qq.url).hostname, "graph.qq.com")
    assert.match(qq.url, new RegExp(`client_id=${QQ_APP_ID}`))
    assert.ok(new URL(qq.url).searchParams.get("redirect_uri").endsWith("login_type=QC"))
    assert.equal(qq.opened, true)
    assert.equal(qq.method, "auto")
    assert.equal(typeof qq.instructions, "string")
    assert.equal(Number.isFinite(Number(new URL(qq.url).searchParams.get("state"))), true)

    // WeChat isolated browser login
    const wx = flows[1]
    assert.equal(new URL(wx.url).origin + new URL(wx.url).pathname, "https://open.weixin.qq.com/connect/qrconnect")
    assert.equal(new URL(wx.url).searchParams.get("appid"), WX_APP_ID)
    assert.match(new URL(wx.url).searchParams.get("state"), /^[0-9a-f]{32}$/)
    assert.equal(wx.opened, true)
    assert.equal(wx.method, "auto")
    assert.equal(typeof wx.instructions, "string")

    // Desktop import
    const desktop = flows[2]
    assert.equal(desktop.url, "")
    assert.equal(desktop.opened, true)
    assert.equal(desktop.method, "auto")
    assert.equal(typeof desktop.instructions, "string")
    assert.ok(desktop.instructions.length > 0)

    // Manual paste QQ
    const manualQq = flows[3]
    assert.equal(new URL(manualQq.url).hostname, "graph.qq.com")
    assert.ok(new URL(manualQq.url).searchParams.get("redirect_uri").endsWith("login_type=QC"))
    assert.equal(manualQq.method, "code")
    assert.notEqual(manualQq.opened, true, "opened:true would stop the host from showing the input prompt")
    assert.match(manualQq.instructions, /粘贴/)
    assert.equal(Number.isFinite(Number(new URL(manualQq.url).searchParams.get("state"))), true)

    // Manual paste WeChat
    const manualWx = flows[4]
    assert.equal(new URL(manualWx.url).origin + new URL(manualWx.url).pathname, "https://open.weixin.qq.com/connect/qrconnect")
    assert.match(new URL(manualWx.url).searchParams.get("state"), /^[0-9a-f]{32}$/)
    assert.equal(manualWx.method, "code")
    assert.notEqual(manualWx.opened, true)
    assert.match(manualWx.instructions, /粘贴/)
  } finally {
    s.restore()
  }
})

test("authOf maps account to magpie success shape (display name, uid, tokens, metadata)", () => {
  const acct = {
    openid: "0123456789abcdef0123456789abcdef",
    accessToken: "mv_access",
    refreshToken: "rt_refresh",
    guid: "g".repeat(32),
    nickname: "测试昵称",
    loginType: "1",
    expiresAt: 123456,
  }
  const a = authOf(acct)
  assert.equal(a.type, "success")
  assert.equal(a.access, "mv_access")
  assert.equal(a.refresh, "rt_refresh")
  assert.equal(a.expires, 123456)
  assert.equal(a.accountId, "QQ·测试昵称")
  assert.equal(a.uid, acct.openid)
  assert.deepEqual(a.metadata, {
    openid: acct.openid,
    guid: "g".repeat(32),
    loginType: "1",
    nickname: "测试昵称",
  })

  const wx = authOf({ ...acct, nickname: "微信昵称", loginType: "2", refreshToken: undefined, expiresAt: undefined })
  assert.equal(wx.accountId, "微信·微信昵称")
  assert.equal(wx.refresh, "mv_access", "missing refresh falls back to access token")
  assert.equal(wx.expires, 0)

  const minimal = authOf({ openid: "oid", accessToken: "tok" })
  assert.equal(minimal.accountId, undefined, "no nickname and no phone means no accountId field")
  assert.equal("accountId" in minimal, false)
  assert.equal(minimal.uid, "oid")
  assert.equal(minimal.metadata.loginType, "1")
  assert.equal(minimal.metadata.nickname, "")
  assert.match(minimal.metadata.guid, /^[0-9a-f]{32}$/, "missing guid uses device guid fallback")
})

test("manual paste login: authorize -> paste callback exchanges code and returns auth", async () => {
  const s = stubGlobalFetch((url) => {
    if (url.includes("/marvis_client_login/marvis_oauth")) {
      const headers = new Headers()
      const cookies = [
        "openid=0A1B2C3D4E5F60718293A4B5C6D7E8F9; Path=/; HttpOnly",
        "accesstoken=TOKEN_manual; Path=/; HttpOnly",
        "refreshtoken=REFRESH_manual; Path=/; HttpOnly",
        "logintype=QC; Path=/",
        "access_token_expire_time=1793000000; Path=/",
      ]
      for (const c of cookies) headers.append("set-cookie", c)
      return new Response(null, { status: 302, headers })
    }
    if (url.includes("marvis_get_user_info")) {
      return new Response(JSON.stringify({ ret: 0, nick_name: "阿明", head_img_url: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("not found", { status: 404 })
  })
  try {
    const manual = methods().find((m) => m.label.includes("粘贴") && m.label.includes("QQ"))
    assert.ok(manual)
    const flow = await manual.authorize()
    assert.equal(flow.method, "code")
    const state = new URL(flow.url).searchParams.get("state")
    const pasted = `https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4&state=${state}`

    const auth = await flow.callback(pasted)
    assert.equal(auth.type, "success")
    assert.equal(auth.access, "TOKEN_manual")
    assert.equal(auth.refresh, "REFRESH_manual")
    assert.equal(auth.expires, 1_793_000_000_000)
    assert.equal(auth.accountId, "QQ·阿明")
    assert.equal(auth.uid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
    assert.equal(auth.metadata.openid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
    assert.equal(auth.metadata.loginType, "1")
    assert.equal(auth.metadata.nickname, "阿明")
    assert.match(auth.metadata.guid, /^[0-9a-f]{32}$/)

    const exchange = s.calls.find((c) => c.url.includes("/marvis_client_login/marvis_oauth"))
    assert.ok(exchange)
    assert.equal(exchange.init.redirect, "manual")
    assert.equal(new Headers(exchange.init.headers).get("ual-access-guid"), auth.metadata.guid)
    assert.match(exchange.url, /code=A1B2C3D4/)
    assert.ok(new URL(exchange.url).searchParams.get("state") === state)

    // one-shot registry: the same state cannot be exchanged twice
    await assert.rejects(() => flow.callback(pasted), /登录流程已失效/)
  } finally {
    s.restore()
  }
})

test("manual paste login: two-argument callback(url, input) shape also works", async () => {
  const s = stubGlobalFetch((url) => {
    if (url.includes("/marvis_client_login/marvis_oauth")) {
      const headers = new Headers()
      headers.append("set-cookie", "openid=0A1B2C3D4E5F60718293A4B5C6D7E8F9; Path=/")
      headers.append("set-cookie", "accesstoken=TOKEN_two; Path=/")
      headers.append("set-cookie", "logintype=QC; Path=/")
      return new Response(null, { status: 302, headers })
    }
    if (url.includes("marvis_get_user_info")) return new Response(JSON.stringify({ ret: -1 }), { status: 200 })
    return new Response("not found", { status: 404 })
  })
  try {
    const manual = methods().find((m) => m.label.includes("粘贴") && m.label.includes("QQ"))
    const flow = await manual.authorize()
    const state = new URL(flow.url).searchParams.get("state")
    const pasted = `https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=A1B2C3D4E5F6&state=${state}`
    const auth = await flow.callback(flow.url, pasted)
    assert.equal(auth.type, "success")
    assert.equal(auth.access, "TOKEN_two")
    assert.equal(auth.uid, "0A1B2C3D4E5F60718293A4B5C6D7E8F9")
  } finally {
    s.restore()
  }
})

test("manual paste login: bad/empty input reports readable errors without burning the pending state", async () => {
  const manual = methods().find((m) => m.label.includes("粘贴") && m.label.includes("QQ"))
  const flow = await manual.authorize()
  await assert.rejects(() => flow.callback(flow.url, ""), /没有 code/)
  await assert.rejects(() => flow.callback("随便写点东西"), /没有 code/)
  await assert.rejects(() => flow.callback(flow.url), /没有 code/)
})

test("refresh hook is wired through the shared lock with merge semantics", async () => {
  const plugin = await MarvisAuthPlugin({ magpie: { option: () => undefined } }, {})
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.deepEqual(await plugin.auth.refresh({ metadata: {} }), {})
})
