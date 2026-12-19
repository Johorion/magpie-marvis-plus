// Shared offline test helpers. All credentials here are fake placeholders.

export const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zq3cAAAAASUVORK5CYII="
export const PNG_DATA_URI = `data:image/png;base64,${PNG_BASE64}`
export const PNG_BYTES = Buffer.from(PNG_BASE64, "base64")

export const FAKE_AUTH = Object.freeze({
  type: "oauth",
  access: "mv_test_offline_only",
  refresh: "rt_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
    nickname: "离线测试",
  },
})

export function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return String(input?.url ?? input)
}

/** Replace globalThis.fetch with a stub and record every call. */
export function stubGlobalFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = urlOf(input)
    const record = { url, input, init: init ?? {} }
    calls.push(record)
    return handler(url, init ?? {}, input)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

export function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

export function errorResponse(status, payload) {
  return jsonResponse(payload, { status })
}

/** Official 302 + Set-Cookie success shape used by login exchange tests. */
export function oauthOk302(overrides = {}) {
  const cookies = [
    "openid=0A1B2C3D4E5F60718293A4B5C6D7E8F9; Path=/; Domain=.qq.com; HttpOnly",
    "accesstoken=TOKEN_abc123; Path=/; Domain=.qq.com; HttpOnly",
    "refreshtoken=REFRESH_def456; Path=/; Domain=.qq.com; HttpOnly",
    `logintype=${overrides.loginType ?? "QC"}; Path=/; Domain=.qq.com`,
    `nickname=${encodeURIComponent(overrides.nickname ?? "阿明")}; Path=/; Domain=.qq.com`,
    "head_img_url=https%3A%2F%2Fthirdqq.qlogo.cn%2Fabc%2F100; Path=/; Domain=.qq.com",
    "access_token_expire_time=1793000000; Path=/; Domain=.qq.com",
    "appid=1903794758; Path=/; Domain=.qq.com",
    "scope=all; Path=/; Domain=.qq.com",
    "is_locked=0; Path=/; Domain=.qq.com",
  ]
  const headers = new Headers()
  for (const cookie of cookies) headers.append("set-cookie", cookie)
  headers.set("location", "https://yybadaccess.3g.qq.com/marvis_client_login/oauth_done")
  return new Response(null, { status: 302, headers })
}

export function sseResponse(chunks, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": contentType, ...extraHeaders } },
  )
}
