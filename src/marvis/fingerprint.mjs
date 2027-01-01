// Device fingerprint helpers for Marvis requests.
//
// qimei36 is a real 36-char hex device id. On Windows it is read lazily from the official
// beacon_napi.node bundled in native/ (same four-file SDK as the desktop client); the remote
// signing service's qimei36 is remembered as a fallback for non-Windows hosts.
// uskey tickets are minted in pure JS by local-uskey.mjs (504 chars).

import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generateQimei } from "./qimei-client.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = join(HERE, "..", "..", "native")
const IS_MAC = process.platform === "darwin"
const APP_KEY = "0WIN06Y06DKV1IUQ"
const MAC_DEFAULTS = { appKey: "0MAC06Y3ZMNM1MH4", clientVersion: "1.60.3111" }
const AGENT_VERSION = "1.60.3800.870"
const PLATFORM_VERSION = "1.60.3800.108"
const OS_VERSION = "Windows-10-10.0.26200"
const HEX36 = /^[0-9a-f]{36}$/i

/** qimei36 learned from the remote signing service (same device as the signer). */
let remoteQimei = ""
/** qimei36 read from the local beacon_napi.node. */
let nativeQimei = ""
/** qimei36 issued by the pure-JS snowflake request (fresh per request). */
let generatedQimei = ""
let qimeiConfigCache
let localQimeiFailed = false
let beacon = null
let beaconTried = false

/** 纯 JS 现申请 qimei36 的开关：MARVIS_LOCAL_QIMEI=0 关闭；测试环境默认关闭。 */
export function localQimeiEnabled() {
  if (process.env.MARVIS_LOCAL_QIMEI === "0") return false
  if (process.env.NODE_TEST_CONTEXT) return false
  return true
}

function qimeiConfig() {
  if (qimeiConfigCache !== undefined) return qimeiConfigCache
  try {
    qimeiConfigCache = JSON.parse(readFileSync(new URL("./qimei-default.json", import.meta.url), "utf8"))
  } catch {
    qimeiConfigCache = null
  }
  return qimeiConfigCache
}

function randomMac() {
  const b = randomBytes(6)
  b[0] = 0x02 | (b[0] & 0xfc)
  if (!b.some((x) => x)) b[5] = 1
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
}

/** 向 snowflake 现申请一枚 qimei36（不依赖 Windows / Python / 签票机）。 */
async function generateLocalQimei() {
  if (!localQimeiEnabled() || localQimeiFailed) return ""
  const cfg = qimeiConfig()
  if (!cfg) return ""
  try {
    const { qimei36: q } = await generateQimei(randomMac(), cfg)
    if (!HEX36.test(q || "")) return ""
    generatedQimei = q.toLowerCase()
    return generatedQimei
  } catch (err) {
    localQimeiFailed = true
    return ""
  }
}

/** Length in bytes of a Marvis uskey value (legacy random helper only). */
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
 * Return a random uskey for a business id. Model requests use the signed 504-char ticket
 * minted by local-uskey.mjs instead.
 *
 * @param {string} [_businessId]
 * @returns {string}
 */
export function uskeyOf(_businessId = "marvis_client") {
  return localUskey()
}

/**
 * Device qimei36. Returns an explicit MARVIS_QIMEI36, the remote signer's value, or the
 * cached native value; call resolveQimei() to trigger the lazy native lookup.
 *
 * @returns {string}
 */
/** 固定来源（env / 远程签票 / 本机 SDK）的 qimei36；没有返回空串。 */
export function fixedQimei36() {
  const env = String(process.env.MARVIS_QIMEI36 ?? "").trim()
  if (HEX36.test(env)) return env.toLowerCase()
  if (remoteQimei) return remoteQimei
  return nativeQimei
}

export function qimei36() {
  return generatedQimei || fixedQimei36()
}

/**
 * Fresh qimei36 for ONE request: ask snowflake for a new device id (2026-12-23 rule: a newly
 * issued qimei36 has to be used right away, reusing one gets 4100404). An empty string means
 * the fresh path is unavailable and the caller falls back to qimei36Ready().
 */
export async function freshQimei36() {
  return await generateLocalQimei()
}

/** macOS native bundle lives in native/macos (Windows files stay at native/ root). */
function nativeAddonPath() {
  return IS_MAC ? join(NATIVE_DIR, "macos", "beacon_napi.node") : join(NATIVE_DIR, "beacon_napi.node")
}

/** macOS client appKey/version come from native/macos/keys.json (synced from the app bundle). */
function macKeys() {
  try {
    const parsed = JSON.parse(readFileSync(join(NATIVE_DIR, "macos", "keys.json"), "utf8"))
    return {
      appKey: String(parsed?.appKey || MAC_DEFAULTS.appKey),
      clientVersion: String(parsed?.clientVersion || MAC_DEFAULTS.clientVersion),
    }
  } catch {
    return { ...MAC_DEFAULTS }
  }
}

/** Lazily load the bundled official SDK and read its real qimei36. */
export function resolveQimei() {
  const known = qimei36()
  if (HEX36.test(known)) return known
  // Offline unit tests must not load the real native SDK; they exercise the worker doubles.
  if (process.env.NODE_TEST_CONTEXT) return ""
  if (beaconTried) return ""
  beaconTried = true
  try {
    const fp = nativeAddonPath()
    if (!existsSync(fp)) return ""
    const require = createRequire(import.meta.url)
    const mod = require(fp)
    beacon = mod
    if (IS_MAC) {
      const keys = macKeys()
      let rc
      try {
        rc = mod.init?.({ appKey: keys.appKey, appVersion: keys.clientVersion })
      } catch {
        rc = undefined
      }
      if (rc !== 0 && rc !== undefined) return ""
    } else {
      // 108 beacon_napi.node: single-argument init(agentVersion) is the working form.
      try {
        mod.init?.(clientVersion())
      } catch {
        mod.init?.(APP_KEY, clientPlatformVersion())
      }
    }
    const v = String(mod.getQimei?.() ?? "").trim()
    if (HEX36.test(v)) nativeQimei = v.toLowerCase()
  } catch {
    /* native unavailable (non-Windows / tests): leave empty */
  }
  return nativeQimei
}

/**
 * Wait briefly for the native SDK to produce qimei36. Windows computes it asynchronously
 * (first getQimei after init can be null); macOS returns it synchronously.
 */
export async function qimei36Ready(timeoutMs = 5000) {
  let v = fixedQimei36()
  if (HEX36.test(v)) return v
  if (process.env.NODE_TEST_CONTEXT) return v
  v = resolveQimei()
  if (HEX36.test(v)) return v
  if (beacon) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      const next = String(beacon.getQimei?.() ?? "").trim()
      if (HEX36.test(next)) {
        nativeQimei = next.toLowerCase()
        return nativeQimei
      }
    }
  }
  // 没有本机 SDK 时：若配置了远程签票服务，仍走远程（保持原设备身份）；
  // 否则纯 JS 现向 snowflake 申请一枚新 qimei36（每请求一枚）。
  if (remoteSigningConfigured()) return ""
  return await generateLocalQimei()
}

/** 与 uskey.mjs 的 remoteSigningEnabled() 同判据（避免循环依赖）。 */
function remoteSigningConfigured() {
  const raw = String(process.env.MARVIS_USKEY_URL || process.env.MARVIS_NATIVE_URL || "").trim()
  if (!raw) return false
  return process.platform !== "win32" || process.env.MARVIS_USKEY_FORCE_REMOTE === "1"
}

/** Remember the remote signer's qimei36 so MarvisExt matches the minted ticket. */
export function rememberQimei(value) {
  const text = String(value ?? "").trim()
  if (HEX36.test(text)) remoteQimei = text.toLowerCase()
}

/** Client/agent version written into MarvisExt.clientVersion. */
export function clientVersion() {
  return String(process.env.MARVIS_CLIENT_VERSION || "").trim() || AGENT_VERSION
}

/** Platform/application version written into MarvisExt.clientPlatformVersion. */
export function clientPlatformVersion() {
  return String(process.env.MARVIS_PLATFORM_VERSION || "").trim() || PLATFORM_VERSION
}

/** OS version written into MarvisExt.osVersion. */
export function osVersion() {
  return String(process.env.MARVIS_OS_VERSION || "").trim() || OS_VERSION
}

/** Whether the native fingerprint SDK supplied qimei36 in this process. */
export function usingNativeFingerprint() {
  return Boolean(nativeQimei)
}

/** Human-readable diagnostic for the fingerprint source. */
export function fingerprintHint() {
  return usingNativeFingerprint()
    ? "本地生成设备指纹（qimei36 来自本机 beacon_napi.node；uskey 由纯 JS 本地签名）"
    : `本地生成设备指纹（qimei36 懒加载本机 ${IS_MAC ? "macos/beacon_napi.node" : "beacon_napi.node"}；uskey 由纯 JS 本地签名）`
}
