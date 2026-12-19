// Marvis login: QQ / WeChat OAuth authorization-code exchange.
//
// redirect_uri is fixed on the Marvis server and must carry ?login_type=<QC|WX>.
// Successful exchange returns 302 + Set-Cookie (not JSON), so redirect must stay "manual".
// The exchange requires Ual-Access-Guid (device guid); missing guid yields -109.

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { hostname, userInfo } from "node:os"
import { BASE, BROWSER_UA, QQ_APP_ID, WX_APP_ID } from "./catalog.mjs"
import { expiresAtOf, ttlFor } from "./expiry.mjs"
import { redactText } from "../infra/redact.mjs"

const REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`

/** Build the authorization page URL. */
export function authorizeUrl(loginType, guid) {
  if (loginType === "WX") {
    const p = new URLSearchParams({
      appid: WX_APP_ID,
      redirect_uri: `${REDIRECT}?login_type=${loginType}`,
      response_type: "code",
      scope: "snsapi_login",
      state: guid,
    })
    return `https://open.weixin.qq.com/connect/qrconnect?${p}`
  }
  // QQ state must be a decimal number, matching the official renderer.
  const p = new URLSearchParams({
    which: "Login",
    display: "pc",
    response_type: "code",
    client_id: QQ_APP_ID,
    redirect_uri: `${REDIRECT}?login_type=${loginType}`,
    state: String(Math.random() * 100),
  })
  return `https://graph.qq.com/oauth2.0/authorize?${p}`
}

/** Extract an authorization code from a bare code, callback URL, JSON blob or code=... text. */
export function extractCode(input) {
  const s = String(input ?? "").trim()
  if (!s) return null
  try {
    const u = new URL(s)
    const c = u.searchParams.get("code")
    if (c) return c
  } catch {
    /* not a URL */
  }
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      const c = j?.code ?? j?.user_info?.code ?? j?.data?.code
      if (typeof c === "string" && c.length > 4) return c
    } catch {
      /* not JSON */
    }
  }
  const m = /(?:^|[?&])code=([^&\s]+)/.exec(s)
  if (m) return decodeURIComponent(m[1])
  if (/^[A-Za-z0-9_-]{8,}$/.test(s)) return s
  return null
}

/** Pick the pasted input from either callback(value) or callback(url, input) shapes. */
export function pastedInputOf(a, b) {
  const cands = [a, b].filter((v) => typeof v === "string" && v.trim())
  if (!cands.length) return ""
  for (const c of cands) if (extractCode(c)) return c
  return cands[cands.length - 1]
}

function loginTypeCode(raw) {
  const s = String(raw ?? "")
  if (s === "2") return "2"
  return /^WX/i.test(s) ? "2" : "1"
}

/** Parse Set-Cookie headers into name -> first value. */
export function parseSetCookies(headers) {
  /** @type {string[]} */
  const lines =
    typeof headers?.getSetCookie === "function"
      ? headers.getSetCookie()
      : String(headers?.get?.("set-cookie") ?? "")
          .split(/,(?=\s*[^;=]+=)/)
          .filter(Boolean)

  const jar = new Map()
  for (const line of lines) {
    const pair = String(line).split(";")[0]
    const i = pair.indexOf("=")
    if (i <= 0) continue
    const name = pair.slice(0, i).trim()
    const value = pair.slice(i + 1).trim()
    if (!name || jar.has(name)) continue
    jar.set(name, value)
  }
  return jar
}

/** Convert login cookies from the 302 response into the internal account shape. */
export function accountFromCookies(jar, opts = {}) {
  const openid = jar.get("openid")
  const accessToken = jar.get("accesstoken") ?? jar.get("access_token")
  if (!openid || !accessToken) return null
  return normalize(
    {
      access_token: accessToken,
      openid,
      refresh_token: jar.get("refreshtoken") || undefined,
      nick_name: jar.get("nickname") || undefined,
      head_img_url: jar.get("head_img_url") || undefined,
      access_token_expire_time: jar.get("access_token_expire_time") || undefined,
      login_type: jar.get("logintype") || opts.loginType || "",
    },
    accessToken,
    openid,
    {
      guid: opts.guid,
      appid: jar.get("appid"),
      scope: jar.get("scope"),
      isLocked: /^(1|true|yes)$/i.test(jar.get("is_locked") ?? ""),
    },
  )
}

function loginError(errCode, msg) {
  const code = Number(errCode)
  const hint =
    code === -109
      ? "（-109 RC_PARAMS_INVALID：请求参数检查未通过 —— 最常见是缺设备 guid（Ual-Access-Guid），也可能是缺 login_type / code、非 GET 或 login_type 非法。参数检查在 code 校验之前，不能据此判断 code 是否过期）"
      : code === -107
        ? "（-107：参数已通过，认证/会话校验失败 —— code 无效、已过期或已被消费，或本次会话不能完成授权。请重新走一遍登录；与账号本身无关）"
        : ""
  return new Error(`登录失败（code=${errCode}）：${redactText(msg)}${hint}`)
}

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s))
  } catch {
    return String(s)
  }
}

function normalize(info, accessToken, openid, extra = {}) {
  const nickname = info?.nick_name ? safeDecode(info.nick_name) : ""
  const type = loginTypeCode(info?.login_type)
  return {
    openid: String(openid),
    accessToken: String(accessToken),
    refreshToken: info?.refresh_token ? String(info.refresh_token) : undefined,
    nickname: nickname || undefined,
    avatar: info?.head_img_url ? safeDecode(info.head_img_url) : undefined,
    loginType: type,
    expiresAt: expiresAtOf(info, { fallbackMs: ttlFor(type) }),
    ...(extra.guid ? { guid: String(extra.guid) } : {}),
    ...(extra.appid ? { appid: String(extra.appid) } : {}),
    ...(extra.scope ? { scope: String(extra.scope) } : {}),
    ...(extra.isLocked ? { isLocked: true } : {}),
  }
}

/** Exchange an OAuth authorization code for login tokens. */
export async function exchangeCode(code, loginType, guid, state) {
  if (!code) {
    throw new Error("换取登录态失败：没有授权码（回调地址里取不到 code=）。请重新走一遍登录。")
  }
  if (!guid) {
    throw new Error(
      "换取登录态失败：缺少设备 guid（请求头 Ual-Access-Guid）。" +
        "不带它服务端一律 -109 RC_PARAMS_INVALID —— 先取一个设备 guid 再换。",
    )
  }

  const params = { login_type: loginType, code }
  if (state) params.state = String(state)
  const query = new URLSearchParams(params).toString()
  const url = `${REDIRECT}?${query}`

  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "User-Agent": BROWSER_UA,
      "Ual-Access-Guid": String(guid),
    },
    signal: AbortSignal.timeout(30_000),
  })

  const fromCookie = accountFromCookies(parseSetCookies(res.headers), { loginType, guid })
  if (fromCookie) return fromCookie

  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location") ?? ""
    throw new Error(
      `登录失败：服务端返回 ${res.status}，但没有下发登录 Cookie（Location=${to || "空"}）。` +
        "请重新走一遍登录。",
    )
  }

  const text = await res.text()
  /** @type {any} */
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(
      `登录接口返回的既不是 302 + Cookie 也不是 JSON（HTTP ${res.status}）：${redactText(text.slice(0, 200)) || "空响应"}`,
    )
  }

  const info = body?.user_info ?? body?.data ?? body ?? null
  const accessToken = info?.access_token ?? info?.accessToken ?? body?.access_token
  const openid = info?.openid ?? info?.openId ?? info?.open_id
  const biz = Number(body?.code ?? 0)

  if (accessToken && openid && (biz === 0 || Number.isNaN(biz))) {
    return normalize(info, accessToken, openid, { guid })
  }

  throw loginError(biz || res.status, body?.msg ?? "未返回 access_token / openid")
}

/** Extract the OAuth state parameter as an exact string; empty string if absent. */
export function stateOf(callbackUrl) {
  try {
    return new URL(String(callbackUrl)).searchParams.get("state") ?? ""
  } catch {
    const m = /[?&]state=([^&\s#]+)/.exec(String(callbackUrl ?? ""))
    return m ? m[1] : ""
  }
}

/** Parse a captured OAuth callback into a login state (JSON body or URL code exchange). */
export async function parseCallback(callbackUrl, body, opts = {}) {
  const loginType = opts.loginType ?? "QC"
  const state = stateOf(callbackUrl) || opts.state || ""
  const guid =
    opts.guid || (loginType === "WX" && /^[0-9a-f]{32}$/i.test(state) ? state : "") || deviceGuid()

  const text = String(body ?? "").trim()
  const jsonText = (() => {
    const a = text.indexOf("{")
    const b = text.lastIndexOf("}")
    return a >= 0 && b > a ? text.slice(a, b + 1) : ""
  })()
  if (jsonText) {
    /** @type {any} */
    let body0
    try {
      body0 = JSON.parse(jsonText)
    } catch {
      body0 = null
    }
    if (body0) {
      const biz = body0.code
      const info = body0.user_info ?? body0.data ?? body0
      const accessToken = info?.access_token ?? info?.accessToken
      const openid = info?.openid ?? info?.openId ?? info?.open_id
      if (typeof biz === "number" && biz !== 0) {
        throw loginError(biz, body0.msg ?? "未返回用户信息")
      }
      if (accessToken && openid) return normalize(info, accessToken, openid, { guid })
    }
  }

  const code = extractCode(callbackUrl)
  if (!code) {
    throw new Error(
      `没能从回调地址里取出授权码（${String(callbackUrl).slice(0, 160) || "空"}）。请重新走一遍登录。`,
    )
  }
  return exchangeCode(code, loginType, guid, state)
}

/**
 * Device guid. Prefer the local Marvis client svid from the registry; otherwise derive a
 * stable 32-char hex value from machine name, username and a fixed salt.
 */
export function deviceGuid() {
  try {
    const out = execFileSync("reg", ["query", String.raw`HKCU\SOFTWARE\Tencent\Marvis\Env`, "/v", "svid"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const m = /svid\s+REG_SZ\s+([0-9a-fA-F]{32})/.exec(out)
    if (m) return m[1].toLowerCase()
  } catch {
    /* Marvis not installed or value absent */
  }
  const seed = `${hostname()}|${userInfo().username ?? ""}|marvis`
  return createHash("md5").update(seed).digest("hex")
}
