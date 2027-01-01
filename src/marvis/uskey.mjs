// Native uskey ticket minting through a persistent Python worker.
//
// Worker: native/uskey_worker.py, JSON-lines over stdio:
//   {"id":n,"bus":"..."} -> {"id":n,"ok":true,"ticket":"..."}
//   {"id":n,"ping":true} -> {"id":n,"ok":true,"getter":"0x...","app_ver":"..."}
//
// Before the worker starts, every DLL listed in native-manifest.json is checked for existence
// and SHA-256. A missing or mismatched asset makes mintAvailable() return false and leaves a
// diagnostic in mintError; callers must not fall back to a random uskey.

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { qimei36Ready, rememberQimei, localQimeiEnabled, freshQimei36 } from "./fingerprint.mjs"
import { mintUskey as mintLocalUskey } from "./local-uskey.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..", "..")
const NATIVE_DIR = join(ROOT, "native")
const WORKER = join(NATIVE_DIR, "uskey_worker.py")
const MANIFEST = join(ROOT, "native-manifest.json")

const ASK_TIMEOUT_MS = 15_000

/** @type {{ proc: import("node:child_process").ChildProcess | null, seq: number, pending: Map<number, { resolve: (v: any) => void, timer: NodeJS.Timeout, proc: import("node:child_process").ChildProcess }>, available: boolean }} */
const S = {
  proc: null,
  seq: 0,
  pending: new Map(),
  available: false,
}
/** Single-flight promise for the initial worker ping so concurrent cold requests share one probe. */
let pingPromise = null

/** Diagnostic text for the last failure. Contains no credentials or account data. */
export let mintError = ""
/** Diagnostic value reported by the worker when the signing DLL is loaded. */
export let mintGetter = ""

function remoteUskeyUrl() {
  const raw = String(process.env.MARVIS_USKEY_URL || process.env.MARVIS_NATIVE_URL || "")
    .trim()
    .replace(/\/+$/, "")
  if (!raw) return ""
  return /\/uskey$/.test(raw) ? raw : raw + "/uskey"
}

/** Linux containers (NAS) cannot load the Windows Beacon DLLs; use the configured signer there. */
function remoteSigningEnabled() {
  return Boolean(remoteUskeyUrl()) && (process.platform !== "win32" || process.env.MARVIS_USKEY_FORCE_REMOTE === "1")
}

function findPython() {
  const envPy = process.env.MARVIS_PYTHON?.trim()
  if (envPy && existsSync(envPy)) return envPy
  const local = process.env.LOCALAPPDATA
  const candidates =
    process.platform === "win32"
      ? [
          local ? join(local, "Programs", "Python", "Python312", "python.exe") : "",
          local ? join(local, "Programs", "Python", "Python311", "python.exe") : "",
          local ? join(local, "Programs", "Python", "Python310", "python.exe") : "",
          "C:\\Windows\\py.exe",
        ].filter((p) => p && existsSync(p))
      : ["/usr/bin/python3", "/usr/local/bin/python3"].filter(existsSync)
  return candidates[0] ?? "python"
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase()
}

/**
 * Verify the worker script and all files listed in native-manifest.json.
 * Exported for diagnostics and offline tests; accepts alternate paths.
 * @returns {{ ok: boolean, error: string }}
 */
export function verifyNativeAssets({
  nativeDir = NATIVE_DIR,
  manifestPath = MANIFEST,
  workerPath = WORKER,
} = {}) {
  if (!existsSync(workerPath)) {
    return { ok: false, error: "native/uskey_worker.py 缺失" }
  }
  if (!existsSync(manifestPath)) {
    return { ok: false, error: "native-manifest.json 缺失" }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch {
    return { ok: false, error: "native-manifest.json 无法解析" }
  }
  const files = manifest?.files
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return { ok: false, error: "native-manifest.json 缺少 files 清单" }
  }
  const entries = Object.entries(files)
  if (entries.length === 0) {
    return { ok: false, error: "native-manifest.json 的 files 清单为空" }
  }
  for (const [name, expected] of entries) {
    if (typeof name !== "string" || !name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || basename(name) !== name) {
      return { ok: false, error: `native-manifest.json 含非法文件名：${name}` }
    }
    const want = typeof expected === "string" ? expected.trim().toUpperCase() : ""
    if (!/^[0-9A-F]{64}$/.test(want)) {
      return { ok: false, error: `native-manifest.json 中 ${name} 的 SHA-256 无效` }
    }
    const full = join(nativeDir, name)
    if (!existsSync(full)) {
      return { ok: false, error: `原生资产缺失：${name}` }
    }
    let actual
    try {
      actual = sha256File(full)
    } catch {
      return { ok: false, error: `原生资产无法读取：${name}` }
    }
    if (actual !== want) {
      return { ok: false, error: `原生资产 SHA-256 不匹配：${name}` }
    }
  }
  return { ok: true, error: "" }
}

function settleProcPending(proc, reason) {
  for (const [id, entry] of [...S.pending]) {
    if (entry.proc !== proc) continue
    clearTimeout(entry.timer)
    S.pending.delete(id)
    entry.resolve({ id, ok: false, err: reason })
  }
}

function ensureWorker() {
  if (S.proc && S.proc.exitCode === null) return S.proc
  const verified = verifyNativeAssets()
  if (!verified.ok) {
    mintError = verified.error
    return null
  }

  let proc
  try {
    proc = spawn(findPython(), [WORKER], {
      env: { ...process.env, MARVIS_NATIVE_DIR: NATIVE_DIR },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    })
  } catch (e) {
    mintError = String(e?.message ?? e)
    return null
  }

  let outBuf = ""
  proc.stdout.setEncoding("utf8")
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk
    let idx
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, idx).trim()
      outBuf = outBuf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        const entry = S.pending.get(msg.id)
        if (entry && entry.proc === proc) {
          S.pending.delete(msg.id)
          clearTimeout(entry.timer)
          entry.resolve(msg)
        }
      } catch {
        /* discard malformed lines */
      }
    }
  })
  // Avoid unhandled stream errors when the child exits mid-write.
  proc.stdin.on("error", () => {})
  proc.on("exit", () => {
    settleProcPending(proc, "worker exited")
    if (S.proc === proc) S.proc = null
  })
  proc.on("error", (e) => {
    if (S.proc === proc) {
      mintError =
        e?.code === "ENOENT"
          ? "未找到 Python 3；请安装 Python 或设置 MARVIS_PYTHON 指向 python.exe"
          : String(e?.message ?? e)
    }
    settleProcPending(proc, "worker failed")
    if (S.proc === proc) S.proc = null
  })

  S.proc = proc
  return proc
}

function ask(req, timeoutMs = ASK_TIMEOUT_MS) {
  const proc = ensureWorker()
  if (proc === null) return Promise.resolve({ ok: false, err: mintError })
  const id = ++S.seq
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      S.pending.delete(id)
      resolve({ id, ok: false, err: "worker timeout" })
    }, timeoutMs)
    S.pending.set(id, { resolve, timer, proc })
    try {
      proc.stdin.write(JSON.stringify({ ...req, id }) + "\n")
    } catch (e) {
      clearTimeout(timer)
      S.pending.delete(id)
      resolve({ id, ok: false, err: String(e?.message ?? e) })
    }
  })
}

/**
 * Probe the worker and signing DLL. Verification runs before the worker is started.
 * Concurrent callers share one ping; a failed probe is not cached so a later request can retry.
 * @returns {Promise<boolean>}
 */
export async function mintAvailable() {
  if (S.available) return true
  if (remoteSigningEnabled()) {
    S.available = true
    mintGetter = ""
    mintError = ""
    return true
  }
  // 纯 JS：qimei36 现申请 + uskey 本地现签，不依赖原生 DLL / Python。
  if (localQimeiEnabled()) {
    S.available = true
    mintGetter = ""
    mintError = ""
    return true
  }
  if (pingPromise) return pingPromise
  pingPromise = (async () => {
    const r = await ask({ ping: true })
    if (r.ok) {
      mintGetter = r.getter ?? ""
      mintError = ""
      S.available = true
      return true
    }
    mintError = r.err ?? "ping failed"
    S.available = false
    return false
  })().finally(() => {
    pingPromise = null
  })
  return pingPromise
}

/**
 * Mint a one-time uskey ticket for the given bus info string.
 * Returns an empty string on failure; callers must treat that as unavailable.
 *
 * @param {string} bus
 * @returns {Promise<string>}
 */
export async function mintUskey(bus, acct = {}) {
  if (!bus) return ""
  // Pure-JS local signing with the real device qimei36: always 504 chars, no child process.
  // (node->python worker tickets were observed at 480 chars and rejected upstream with 4100404.)
  let qimei = await freshQimei36()
  if (!/^[0-9a-f]{36}$/i.test(qimei)) qimei = await qimei36Ready()
  if (/^[0-9a-f]{36}$/i.test(qimei)) {
    try {
      const local = mintLocalUskey(qimei, String(bus))
      if (local) {
        mintError = ""
        return local
      }
    } catch (err) {
      mintError = `本地 uskey 签名失败：${String(err?.message ?? err).slice(0, 120)}`
    }
  }
  if (remoteSigningEnabled()) {
    const url = remoteUskeyUrl()
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          busid: "marvis",
          businfo: String(bus),
          common: {
            guid: String(acct.guid ?? ""),
            login_openid: String(acct.openid ?? ""),
            login_type: "6",
          },
        }),
        signal: AbortSignal.timeout(15_000),
      })
      let text = ""
      try {
        text = await res.text()
      } catch {
        /* fall through to the HTTP error below */
      }
      let body = {}
      try {
        body = JSON.parse(text)
      } catch {
        /* non-JSON error page */
      }
      const ticket = String(body?.uskey ?? body?.ticket ?? "")
      if (res.ok && ticket) {
        rememberQimei(body?.qimei36)
        mintError = ""
        return ticket
      }
      mintError = `远程签票失败 HTTP ${res.status}${body?.error ? "：" + String(body.error).slice(0, 120) : ""}`
      return ""
    } catch (err) {
      mintError = `远程签票不可达：${String(err?.message ?? err).slice(0, 120)}`
      return ""
    }
  }
  const r = await ask({ bus })
  if (r.ok && r.ticket) {
    mintError = ""
    return r.ticket
  }
  mintError = r.err ?? "mint failed"
  return ""
}

/** Human-readable signing status for diagnostics. */
export function mintHint() {
  if (remoteSigningEnabled()) {
    return mintError ? `远程签票不可用：${mintError}` : `远程 uskey 签票（${remoteUskeyUrl()}）`
  }
  return mintGetter
    ? `Beacon DLL 真票（worker getter ${mintGetter}）`
    : `真票通道不可用：${mintError || "未探测"}；uskey 签名不可用，不会退回随机值`
}

/** Stop the worker and reset cached state. Intended for shutdown and tests. */
export function shutdownUskey() {
  const proc = S.proc
  S.proc = null
  pingPromise = null
  for (const [id, entry] of [...S.pending]) {
    clearTimeout(entry.timer)
    S.pending.delete(id)
    entry.resolve({ id, ok: false, err: "worker shutdown" })
  }
  S.available = false
  mintGetter = ""
  mintError = ""
  if (proc) {
    try {
      proc.kill()
    } catch {
      /* already exited */
    }
  }
}

/** Alias for shutdownUskey(). */
export const resetUskey = shutdownUskey
