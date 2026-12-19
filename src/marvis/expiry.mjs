// Normalize upstream login expiry fields to an absolute millisecond timestamp.
//
// access_token_expire_time is absolute (seconds or milliseconds); expires_in is relative
// seconds (WeChat uses ~7200 = 2 hours). They must not share one heuristic.

/** Fallback TTL when upstream supplies no expiry field: 30 days. */
export const DEFAULT_TTL_MS = 30 * 24 * 60 * 60_000

/** WeChat token TTL observed upstream (expires_in=7200); used for import fallback. */
export const WX_TTL_MS = 2 * 60 * 60_000

/**
 * Compute an absolute millisecond expiry from user_info.
 * Priority: access_token_expire_time -> expires_in -> fallbackMs.
 *
 * @param {any} info
 * @param {{ fallbackMs?: number, now?: number }} [opts]
 * @returns {number}
 */
export function expiresAtOf(info, { fallbackMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  const abs = Number(info?.access_token_expire_time ?? 0)
  if (Number.isFinite(abs) && abs > 0) return abs > 1e12 ? abs : abs * 1000

  const rel = Number(info?.expires_in ?? 0)
  if (Number.isFinite(rel) && rel > 0) return now + rel * 1000

  return now + fallbackMs
}

/**
 * Fallback TTL by login type for import paths that lack expires_in.
 * @param {unknown} loginType "1"/"2"/"QC"/"WX"
 * @returns {number} milliseconds
 */
export function ttlFor(loginType) {
  const s = String(loginType ?? "").toUpperCase()
  return s === "2" || s === "WX" || s === "WXAPP" ? WX_TTL_MS : DEFAULT_TTL_MS
}
