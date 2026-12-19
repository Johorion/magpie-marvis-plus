// Device fingerprint helpers for Marvis requests.
//
// qimei36 requires the desktop client's native SDK, which is not present in the fixed assets;
// therefore qimei36() returns "" and callers omit the field entirely. uskey tickets are minted
// by the persistent native worker in uskey.mjs, not generated here.

import { randomBytes } from "node:crypto"

/** qimei36 learned from the remote signing service (same device as the signer). */
let remoteQimei = ""

/** Length in bytes of a Marvis uskey value. */
export const USKEY_BYTES = 376

/** Local random uskey formatted like the upstream value (base64). */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/** Backwards-compatible alias for localUskey(). */
export function syntheticUskey() {
  return localUskey()
}

/**
 * Return a uskey for a business id. No native fingerprint SDK is shipped, so this yields
 * a locally generated value; model requests use the signed worker ticket instead.
 *
 * @param {string} [_businessId]
 * @returns {string}
 */
export function uskeyOf(_businessId = "marvis_client") {
  return localUskey()
}

/**
 * Device qimei36. The fixed assets do not include a qimei provider, so the real value
 * is unavailable and an empty string is returned.
 *
 * @returns {string}
 */
export function qimei36() {
  return remoteQimei
}

/** Remember the remote signer's qimei36 so MarvisExt matches the minted ticket. */
export function rememberQimei(value) {
  const text = String(value ?? "").trim()
  if (text) remoteQimei = text
}

/** Whether the native fingerprint SDK is in use (false in this build). */
export function usingNativeFingerprint() {
  return false
}

/** Human-readable diagnostic for the fingerprint source. */
export function fingerprintHint() {
  return usingNativeFingerprint()
    ? "使用 native Beacon SDK 现签设备指纹"
    : "本地生成设备指纹（qimei36 留空；uskey 请求时由本机 worker 现签）"
}
