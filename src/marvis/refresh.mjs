// auth.refresh implementation for Marvis.
//
// The working endpoint is POST /marvis_client_login/marvis_refresh_token with body
// {"userInfo":{"openId","refreshToken","accessToken","loginType":"Marvis"}}.
// Refreshes are serialized per account; only -107/-101 mark the login as expired.
// Returned fields merge with existing metadata; empty refresh_token falls back to the old one.

import { BASE, REFRESH_PATH } from "./catalog.mjs"
import { expiresAtOf } from "./expiry.mjs"
import { accountLabel, fetchUserProfile } from "./profile.mjs"
import { businessHeaders } from "./protocol.mjs"
import { createRefreshLock } from "./refresh-lock.mjs"
import { redactText } from "../infra/redact.mjs"

const lock = createRefreshLock()

/** Business codes meaning the login session is no longer valid. */
const FATAL_CODES = new Set([-107, -101])

/**
 * Returns the magpie refresh hook: refresh(authOrGetter, provider).
 *
 * @returns {(authOrGetter: any, _provider?: any) => Promise<Record<string, unknown>>}
 */
export function refreshHook() {
  return async (authOrGetter, _provider) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    const meta = auth?.metadata ?? {}
    const refreshToken = String(auth?.refresh ?? "")
    if (!refreshToken) return {}

    const key = String(meta.openid || auth?.uid || auth?.access || refreshToken)

    return lock.run(key, async () => {
      const acct = {
        openid: String(meta.openid ?? ""),
        accessToken: String(auth?.access ?? auth?.key ?? ""),
        guid: String(meta.guid ?? ""),
        loginType: String(meta.loginType ?? "1"),
      }

      const body = JSON.stringify({
        userInfo: {
          openId: acct.openid,
          refreshToken,
          accessToken: acct.accessToken,
          loginType: "Marvis",
        },
      })
      const url = `${BASE}${REFRESH_PATH}`

      /** @type {Response} */
      let res
      try {
        res = await fetch(url, {
          method: "POST",
          headers: businessHeaders(acct, { query: body, method: "POST" }),
          body,
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err) {
        throw new Error(`续期请求发不出去：${err?.message ?? err}`)
      }

      const text = await res.text()

      /** @type {any} */
      let json
      try {
        json = JSON.parse(text)
      } catch {
        throw new Error(`续期接口返回的不是 JSON（${res.status}）：${redactText(text.slice(0, 200))}`)
      }

      const info = json?.user_info ?? json?.data ?? null
      const biz = Number(json?.code ?? 0)
      const access = String(info?.access_token ?? info?.accessToken ?? "")

      if (!access || biz !== 0) {
        const err = new Error(`续期失败（code=${json?.code ?? "?"}）：${redactText(json?.msg ?? text.slice(0, 200))}`)
        if (FATAL_CODES.has(biz)) err.signIn = "expired"
        throw err
      }

      const nextRefresh = String(info?.refresh_token || info?.refreshToken || "") || refreshToken

      let profile = null
      try {
        profile = await fetchUserProfile(
          { ...acct, accessToken: access, refreshToken: nextRefresh },
          { loginType: acct.loginType },
        )
      } catch {
        /* profile lookup is best effort */
      }
      const nickname = profile?.nickname ?? meta.nickname
      const label = accountLabel(nickname, meta.loginType)
      return {
        access,
        refresh: nextRefresh,
        expires: expiresAtOf(info),
        ...(label ? { accountId: label } : {}),
        ...(profile?.avatar ? { avatar: profile.avatar } : {}),
        metadata: { ...meta, ...(nickname ? { nickname: String(nickname) } : {}) },
      }
    })
  }
}
