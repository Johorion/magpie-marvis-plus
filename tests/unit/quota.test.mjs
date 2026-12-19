// Quota window shape validation, wallet usage hook and nextResetAt.

import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  QuotaShapeError,
  toIso,
  usageWindow,
  usage,
} from "../../src/marvis/quota.mjs"
import { nextResetAt, usageHook } from "../../src/magpie/usage.mjs"
import { ACCESS_KEY, BASE, BROWSER_UA, BUSINESS_ID } from "../../src/marvis/catalog.mjs"
import { stubGlobalFetch } from "../fixtures/helpers.mjs"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  metadata: { openid: "0123456789abcdef0123456789abcdef", guid: "a".repeat(32), loginType: "2" },
})

test("toIso: ISO strings, Date, epoch seconds/ms and local datetime strings", () => {
  assert.equal(toIso("2026-11-15T16:00:00Z"), "2026-11-15T16:00:00.000Z")
  assert.equal(toIso(new Date("2026-11-15T16:00:00Z")), "2026-11-15T16:00:00.000Z")
  assert.equal(toIso(1_796_545_945), "2026-12-06T08:32:25.000Z")
  assert.equal(toIso(1_796_545_945_000), "2026-12-06T08:32:25.000Z")
  assert.equal(toIso(1_796_545_945, "resetsAt"), "2026-12-06T08:32:25.000Z")
  assert.equal(toIso(undefined), undefined)
  assert.equal(toIso(null), undefined)
  const local = toIso("2026-01-02 03:04:05")
  const d = new Date(local)
  assert.equal(d.getFullYear(), 2026)
  assert.equal(d.getMonth(), 0)
  assert.equal(d.getDate(), 2)
  assert.equal(d.getHours(), 3)
  assert.equal(d.getMinutes(), 4)
  assert.equal(d.getSeconds(), 5)
  const slash = toIso("2026/01/02 03:04")
  assert.equal(new Date(slash).getMinutes(), 4)
})

test("toIso: invalid values throw QuotaShapeError naming the field", () => {
  for (const [value, field] of [
    [new Date(NaN), "resetsAt"],
    [Number.NaN, "runsOutAt"],
    [1e20, "until"],
    ["not a date", "resetsAt"],
    ["2026-99-99", "resetsAt"],
  ]) {
    assert.throws(() => toIso(value, field), (err) => err instanceof QuotaShapeError && err.message.includes(field))
  }
})

test("usageWindow: share window copies fields, normalizes time keys and drops textOnly flag", () => {
  const out = usageWindow({
    name: "5 hours",
    used: 37,
    resetsAt: "2026-11-15T16:00:00Z",
    runsOutAt: 1_796_545_945,
    until: new Date("2026-12-01T00:00:00Z"),
    span: "18000",
    textOnly: false,
  })
  assert.equal(out.name, "5 hours")
  assert.equal(out.used, 37)
  assert.equal(out.resetsAt, "2026-11-15T16:00:00.000Z")
  assert.equal(out.runsOutAt, "2026-12-06T08:32:25.000Z")
  assert.equal(out.until, "2026-12-01T00:00:00.000Z")
  assert.equal(out.span, 18000)
  assert.equal("textOnly" in out, false)
})

test("usageWindow: quantity window computes used percentage with two-decimal rounding", () => {
  assert.equal(usageWindow({ name: "tokens", amount: 37, limit: 1000 }).used, 3.7)
  assert.equal(usageWindow({ name: "tokens", amount: 1, limit: 3 }).used, 33.33)
  assert.equal(usageWindow({ name: "tokens", amount: 2, limit: 3 }).used, 66.67)
  assert.equal(usageWindow({ name: "tokens", amount: 0, limit: 10 }).used, 0)
  const explicit = usageWindow({ name: "tokens", amount: 37, limit: 1000, used: 12 })
  assert.equal(explicit.used, 12, "explicit used wins")
  const numeric = usageWindow({ name: "tokens", amount: "37", limit: "1000" })
  assert.equal(numeric.amount, 37)
  assert.equal(numeric.limit, 1000)
})

test("usageWindow: wallet windows keep balance and reject mixed shape keys", () => {
  const out = usageWindow({ name: "钱包", balance: "6291", unit: "tokens" })
  assert.equal(out.balance, 6291)
  assert.equal(out.used, undefined)
  assert.throws(
    () => usageWindow({ name: "钱包", balance: 10, used: 1 }),
    (err) => err instanceof QuotaShapeError && /不要再给 used/.test(err.message),
  )
  assert.throws(
    () => usageWindow({ name: "钱包", balance: 10, amount: 1, limit: 2 }),
    (err) => err instanceof QuotaShapeError && /不要再给 amount\/limit/.test(err.message),
  )
  for (const balance of ["abc", NaN, Infinity]) {
    assert.throws(() => usageWindow({ name: "钱包", balance }), QuotaShapeError)
  }
})

test("usageWindow: textOnly and aside rules", () => {
  const textOut = usageWindow({ name: "冻结中", textOnly: true, display: "冻结 1,234" })
  assert.deepEqual(textOut, { name: "冻结中", display: "冻结 1,234" })
  for (const extra of [{ used: 1 }, { balance: 1 }, { amount: 1, limit: 2 }]) {
    assert.throws(
      () => usageWindow({ name: "t", textOnly: true, display: "x", ...extra }),
      (err) => err instanceof QuotaShapeError && /textOnly/.test(err.message),
    )
  }
  assert.throws(
    () => usageWindow({ name: "t", textOnly: true }),
    (err) => err instanceof QuotaShapeError && /必须有 display/.test(err.message),
  )
  assert.throws(
    () => usageWindow({ name: "t", textOnly: true, display: "  " }),
    QuotaShapeError,
  )
  assert.throws(
    () => usageWindow({ name: "a", aside: true, amount: 1, limit: 2 }),
    (err) => err instanceof QuotaShapeError && /aside/.test(err.message),
  )
  const asideUsed = usageWindow({ name: "a", aside: true, used: 0, display: "5,500" })
  assert.equal(asideUsed.aside, true)
  assert.equal(asideUsed.used, 0)
})

test("usageWindow: missing name, amount/limit pairing, non-finite numbers and missing used throw", () => {
  const throwsShape = (input, pattern) =>
    assert.throws(
      () => usageWindow(input),
      (err) => err instanceof QuotaShapeError && (!pattern || pattern.test(err.message)),
    )
  throwsShape({}, /必须有 name/)
  throwsShape({ name: "  " }, /必须有 name/)
  throwsShape({ name: "x", amount: 1 }, /amount 与 limit 必须成对/)
  throwsShape({ name: "x", limit: 100 }, /amount 与 limit 必须成对/)
  throwsShape({ name: "x", amount: "abc", limit: 100 }, /amount\/limit 必须是有限数字/)
  throwsShape({ name: "x", amount: 1, limit: 0 }, /limit > 0/)
  throwsShape({ name: "x", amount: 1, limit: -5 }, /limit > 0/)
  throwsShape({ name: "x", amount: Infinity, limit: 100 }, /有限数字/)
  throwsShape({ name: "x" }, /used 必填/)
  throwsShape({ name: "x", used: "abc" }, /used 必填/)
  throwsShape({ name: "x", used: undefined }, /used 必填/)
  throwsShape({ name: "x", used: 0, span: 0 }, /span/)
  throwsShape({ name: "x", used: 0, span: -1 }, /span/)
  throwsShape({ name: "x", used: 0, span: 1.5 }, /span/)
  throwsShape({ name: "x", used: 0, span: "abc" }, /span/)
})

test("usage: validates windows array, routable presence, top-level times and error type", () => {
  const value = usage({
    plan: "Test",
    resetsAt: "2026-11-15T16:00:00Z",
    windows: [{ name: "令牌", amount: 37, limit: 1_000_000, unit: "tokens" }],
  })
  assert.equal(value.plan, "Test")
  assert.equal(value.resetsAt, "2026-11-15T16:00:00.000Z")
  assert.equal(value.windows.length, 1)
  assert.equal(value.windows[0].used, 0)
  assert.throws(() => usage({ windows: "nope" }), (err) => err instanceof QuotaShapeError && /必须是数组/.test(err.message))
  assert.throws(
    () => usage({ windows: [{ name: "only", textOnly: true, display: "x" }] }),
    (err) => err instanceof QuotaShapeError && /所有窗口都不参与路由/.test(err.message),
  )
  assert.throws(
    () => usage({ windows: [{ name: "aside", aside: true, used: 0 }] }),
    (err) => err instanceof QuotaShapeError && /所有窗口都不参与路由/.test(err.message),
  )
  assert.throws(() => usage({ error: 42 }), (err) => err instanceof QuotaShapeError && /error 必须是字符串/.test(err.message))
  assert.equal(usage({ error: "尚未登录 Marvis", windows: [] }).error, "尚未登录 Marvis")
  assert.equal(usage({ windows: [] }).windows.length, 0)
  assert.equal(usage({ plan: "x" }).plan, "x")
})

test("nextResetAt: next Beijing midnight expressed in UTC", () => {
  assert.equal(nextResetAt(new Date("2026-11-15T11:02:00Z")), "2026-11-15T16:00:00.000Z")
  assert.equal(nextResetAt(new Date("2026-11-15T15:59:00Z")), "2026-11-15T16:00:00.000Z")
  assert.equal(nextResetAt(new Date("2026-11-15T16:00:00Z")), "2026-11-16T16:00:00.000Z")
  assert.equal(nextResetAt(new Date("2026-11-15T16:30:00Z")), "2026-11-16T16:00:00.000Z")
  assert.equal(nextResetAt(new Date("2026-11-15T00:00:00Z")), "2026-11-15T16:00:00.000Z")
  assert.match(nextResetAt(), /^\d{4}-\d{2}-\d{2}T16:00:00\.000Z$/)
})

test("usageHook: not logged in reports error instead of fake zeros", async () => {
  const hook = usageHook()
  for (const auth of [null, {}, { access: "a", metadata: {} }, { metadata: { openid: "o" } }]) {
    const out = await hook(async () => auth)
    assert.match(out.error, /尚未登录/)
    assert.deepEqual(out.windows, [])
  }
})

test("usageHook: wallet response becomes token window with signed POST and computed used/display", async () => {
  const s = stubGlobalFetch(
    () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { total_tokens: 10_000_000, used_tokens: 2_500_000, frozen_tokens: 1234, avail_tokens: 7_498_766 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const before = new Date()
    const out = await usageHook()(async () => AUTH)
    const after = new Date()
    assert.equal(s.calls.length, 1)
    const { url, init } = s.calls[0]
    assert.equal(url, `${BASE}/v3/marvis_get_wallet`)
    assert.equal(init.method, "POST")
    assert.equal(init.body, "{}")
    assert.ok(init.signal instanceof AbortSignal)
    const h = init.headers
    assert.equal(h["Ual-Access-Businessid"], BUSINESS_ID)
    assert.equal(h["Ual-Access-Openid"], AUTH.metadata.openid)
    assert.equal(h["Ual-Access-Access-Token"], AUTH.access)
    assert.equal(h["Ual-Access-Guid"], AUTH.metadata.guid)
    assert.equal(h["Ual-Access-Login-Type"], "2")
    assert.equal(h["User-Agent"], BROWSER_UA)
    assert.equal(h["Ual-Access-MarvisExt"], undefined)
    assert.match(h["Ual-Access-Timestamp"], /^\d+$/)
    assert.match(h["Ual-Access-Nonce"], /^\d{4}$/)
    const expected = createHash("md5")
      .update("{}" + h["Ual-Access-Timestamp"] + ACCESS_KEY + h["Ual-Access-Nonce"])
      .digest("hex")
    assert.equal(h["Ual-Access-Signature"], expected)

    assert.equal(out.plan, "Marvis 令牌")
    assert.equal(out.windows.length, 2)
    const main = out.windows[0]
    assert.equal(main.name, "令牌用量")
    assert.equal(main.amount, 2_500_000)
    assert.equal(main.limit, 10_000_000)
    assert.equal(main.used, 25)
    assert.equal(main.unit, "tokens")
    assert.equal(main.display, "7,498,766 可用 / 共 10,000,000")
    const reset = new Date(main.resetsAt).getTime()
    assert.ok(reset >= new Date(nextResetAt(before)).getTime())
    assert.ok(reset <= new Date(nextResetAt(after)).getTime())
    const frozen = out.windows[1]
    assert.equal(frozen.name, "冻结中")
    assert.equal(frozen.used, undefined)
    assert.equal(frozen.balance, undefined)
    assert.equal(frozen.amount, undefined)
    assert.equal(frozen.display, "冻结 1,234")
  } finally {
    s.restore()
  }
})

test("usageHook: frozen=0 omits the frozen window; missing avail computes total-used; auth.key fallback", async () => {
  const s = stubGlobalFetch(
    () =>
      new Response(
        JSON.stringify({ data: { total_tokens: 1000, used_tokens: 250, frozen_tokens: 0 } }),
        { status: 200 },
      ),
  )
  try {
    const out = await usageHook()(async () => ({
      key: "mv_key_only",
      metadata: { openid: "openid-only" },
    }))
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].init.headers["Ual-Access-Access-Token"], "mv_key_only")
    assert.equal(s.calls[0].init.headers["Ual-Access-Login-Type"], "1")
    assert.equal(out.windows.length, 1)
    assert.equal(out.windows[0].display, "750 可用 / 共 1,000")
    assert.equal(out.windows[0].used, 25)
  } finally {
    s.restore()
  }
})

test("usageHook: invalid or zero wallet totals return an error instead of throwing", async () => {
  const cases = [
    { total_tokens: 0, used_tokens: 0 },
    { total_tokens: -1, used_tokens: 0 },
    { total_tokens: "not-a-number", used_tokens: 0 },
    { total_tokens: 1000, used_tokens: -5 },
    { total_tokens: 1000, used_tokens: 0, frozen_tokens: "bad" },
  ]
  for (const data of cases) {
    const s = stubGlobalFetch(() => new Response(JSON.stringify({ data }), { status: 200 }))
    try {
      const out = await usageHook()(async () => AUTH)
      assert.ok(out.error, JSON.stringify(data))
      assert.deepEqual(out.windows, [])
    } finally {
      s.restore()
    }
  }
})

test("usageHook: upstream/network/parse failures return error + empty windows", async () => {
  const cases = [
    [() => new Response("server error", { status: 500 }), /HTTP 500/],
    [() => new Response("<html>", { status: 200 }), /读取令牌钱包失败/],
    [() => new Response(JSON.stringify({ code: 0 }), { status: 200 }), /返回体没有 data/],
    [() => Promise.reject(new TypeError("fetch failed")), /fetch failed/],
  ]
  for (const [handler, pattern] of cases) {
    const s = stubGlobalFetch(handler)
    try {
      const out = await usageHook()(async () => AUTH)
      assert.match(out.error, /^读取令牌钱包失败：/)
      assert.match(out.error, pattern)
      assert.deepEqual(out.windows, [])
    } finally {
      s.restore()
    }
  }
})
