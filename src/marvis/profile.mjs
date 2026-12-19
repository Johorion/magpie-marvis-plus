// QQ / WeChat nickname and avatar lookup.
//
// Upstream requires a signed POST to /marvis_client/marvis_get_user_info with a userInfo body.
// Failures return null; never invent an account name.

import { BASE, BUSINESS_ID } from "./catalog.mjs"
import { ualSignature } from "./protocol.mjs"

const USER_INFO_URL = `${BASE}/marvis_client/marvis_get_user_info`

function rawLoginType(v) {
  const s = String(v ?? "").toUpperCase()
  if (s === "2" || s === "WX" || s === "WXAPP") return "WX"
  return "QC"
}

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s))
  } catch {
    return String(s)
  }
}

/** "1"/"QC" -> QQ; "2"/"WX" -> 微信. */
export function platformLabel(loginType) {
  const s = String(loginType ?? "").toUpperCase()
  return s === "2" || s === "WX" || s === "WXAPP" ? "微信" : "QQ"
}

/** Card label: QQ·nickname / 微信·nickname, or empty string without a nickname. */
export function accountLabel(nickname, loginType) {
  const name = String(nickname ?? "").trim()
  return name ? `${platformLabel(loginType)}·${name}` : ""
}

/** Fetch the current account nickname and avatar; returns null on any failure. */
export async function fetchUserProfile(acct, opts = {}) {
  const openid = String(acct?.openid ?? "")
  const accessToken = String(acct?.accessToken ?? "")
  const guid = String(acct?.guid ?? "")
  if (!openid || !accessToken || !guid) return null

  const body = JSON.stringify({
    userInfo: {
      openId: openid,
      accessToken,
      refreshToken: String(acct?.refreshToken ?? ""),
      loginType: rawLoginType(opts.loginType ?? acct?.loginType),
      guid,
    },
  })
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  const signature = ualSignature(body, timestamp, nonce)

  /** @type {Response} */
  let res
  try {
    res = await fetch(USER_INFO_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Accept: "application/json",
        "Ual-Access-Businessid": BUSINESS_ID,
        "Ual-Access-Timestamp": timestamp,
        "Ual-Access-Nonce": nonce,
        "Ual-Access-Signature": signature,
      },
      body,
      signal: opts.signal ?? AbortSignal.timeout(10_000),
    })
  } catch {
    return null
  }

  /** @type {any} */
  let json
  try {
    json = await res.json()
  } catch {
    return null
  }
  if (json?.ret !== 0 || !json?.nick_name) return null

  const nickname = safeDecode(json.nick_name).trim()
  if (!nickname) return null
  const avatar = json.head_img_url ? safeDecode(json.head_img_url) : ""
  return { nickname, ...(avatar ? { avatar } : {}) }
}
