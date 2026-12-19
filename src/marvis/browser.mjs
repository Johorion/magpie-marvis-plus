// Isolated browser login: launch a disposable Chromium, let the user authorize, and
// intercept the OAuth callback at the CDP request stage before it is sent.
//
// Intercepting at Request stage keeps the authorization code unused so Node can exchange it
// once with the matching device guid. No third-party dependencies; Node 22+ WebSocket is used.

import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BROWSER_UA } from "./catalog.mjs"

const WIN_EXES = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "Brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "msedge.exe",
]

/** Marvis client Electron UA; the OAuth server identifies callers by it. */
const CHROME_UA = BROWSER_UA

const CALLBACK_PATH = "marvis_client_login/marvis_oauth"

/** Default CDP urlPattern for callback interception. */
export const DEFAULT_CALLBACK_PATTERN = "*marvis_oauth*"

/** Static completion page returned to the browser after the callback is intercepted. */
export const COMPLETE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权完成</title>
<style>
  html,body{margin:0;height:100%;background:#f6f7f9;color:#1a1a1a;
    font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #e6e8eb;border-radius:14px;padding:36px 44px;
    box-shadow:0 12px 32px rgba(0,0,0,.06);text-align:center;max-width:420px}
  .tick{font-size:44px;line-height:1}
  h1{font-size:20px;margin:14px 0 8px;font-weight:600}
  p{margin:6px 0;color:#4b5563;font-size:14px}
  .muted{color:#9aa2ae;font-size:13px;margin-top:18px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tick">✓</div>
      <h1>授权完成</h1>
      <p>已拿到授权码，正在换取登录态…</p>
      <p class="muted">这个窗口会自动关闭，请回到 magpie 查看结果。</p>
    </div>
  </div>
</body>
</html>`

/** Whether a URL is the login callback (matcher first, then callback path + code/error). */
export function isCallbackUrl(url, matcher) {
  const u = String(url ?? "")
  if (!u) return false
  if (matcher instanceof RegExp && matcher.test(u)) return true
  if (!u.includes(CALLBACK_PATH)) return false
  try {
    const params = new URL(u).searchParams
    return params.has("code") || params.has("error") || params.has("error_description")
  } catch {
    return false
  }
}

/** Query Windows App Paths registry for an executable; empty string if not found. */
export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        })
        const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
        const path = line?.split("REG_SZ")[1]?.trim()
        if (path && existsSync(path)) return path
      } catch {
        /* key not present */
      }
    }
  }
  return ""
}

/** Candidate browsers in priority order (existence is not checked here). */
export function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath } = {}) {
  const h = env.HOME || env.USERPROFILE || ""
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const pf = env.PROGRAMFILES || ""
  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
  const add = (list, name, path) => {
    if (path) list.push({ name, path })
  }

  if (platform === "win32") {
    const list = []
    for (const exe of WIN_EXES) {
      const fromRegistry = lookup(exe)
      if (fromRegistry) add(list, exe.replace(/\.exe$/i, ""), fromRegistry)
    }
    add(list, "Chrome", join(pf, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", join(pf86, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", join(local, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chromium", join(local, "Chromium", "Application", "chrome.exe"))
    add(list, "Chromium", join(pf, "Chromium", "Application", "chrome.exe"))
    add(list, "360极速浏览器X", join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"))
    add(list, "360浏览器", join(local, "360Chrome", "Chrome", "Application", "360chrome.exe"))
    add(list, "360安全浏览器", join(roaming, "secoresdk", "360se6", "Application", "360se.exe"))
    add(list, "QQ浏览器", join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"))
    add(list, "Brave", join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Brave", join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Vivaldi", join(local, "Vivaldi", "Application", "vivaldi.exe"))
    add(list, "Opera", join(local, "Programs", "Opera", "opera.exe"))
    add(list, "Opera", join(roaming, "Opera Software", "Opera Stable", "opera.exe"))
    add(list, "搜狗浏览器", join(local, "SogouExplorer", "SogouExplorer.exe"))
    add(list, "2345浏览器", join(local, "2345Explorer", "2345Explorer.exe"))
    add(list, "猎豹浏览器", join(local, "liebao", "liebao.exe"))
    add(list, "Maxthon", join(roaming, "Maxthon3", "Bin", "Maxthon.exe"))
    add(list, "UC浏览器", join(local, "UCBrowser", "Application", "UCBrowser.exe"))
    add(list, "夸克浏览器", join(local, "Quark", "Quark.exe"))
    add(list, "Edge", join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"))
    add(list, "Edge", join(pf, "Microsoft", "Edge", "Application", "msedge.exe"))
    return dedupe(list)
  }

  if (platform === "darwin") {
    return [
      ["Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
      ["Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
      ["Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
      ["Vivaldi", "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi"],
      ["Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    ].map(([name, path]) => ({ name, path }))
  }

  return [
    ["Chrome", join(h, ".config/google-chrome/chrome")],
    ["Chromium", join(h, ".config/chromium/chrome")],
    ["Brave", join(h, ".config/BraveSoftware/Brave-Browser/brave")],
    ["Vivaldi", join(h, ".config/vivaldi/vivaldi")],
    ["Edge", join(h, ".config/microsoft-edge/msedge")],
  ].map(([name, path]) => ({ name, path }))
}

function dedupe(list) {
  const seen = new Set()
  return list.filter((x) => {
    const key = x.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

let browserCache = null
let browserCached = false

/** First candidate that exists on disk; cached per process to avoid repeated registry reads. */
export function findBrowser({ platform = process.platform, env = process.env, exists = existsSync, lookup = registryAppPath } = {}) {
  if (browserCached) return browserCache
  browserCache = browserCandidates({ platform, env, lookup }).find((b) => exists(b.path)) ?? null
  browserCached = true
  return browserCache
}

/** Clear the cached browser lookup (tests). */
export function resetBrowserCache() {
  browserCache = null
  browserCached = false
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function getJson(url, timeoutMs = 3000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * Open the isolated browser and intercept the OAuth callback before it is sent.
 *
 * @param {object} o
 * @param {{name:string,path:string}} o.browser
 * @param {string} o.url
 * @param {RegExp} [o.match]
 * @param {string} [o.pattern]
 * @param {Record<string,string>} [o.extraHeaders]
 * @param {number} [o.timeoutMs]
 * @param {number} [o.settleMs]
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{url:string, body:string, browser:string, intercepted:boolean}>}
 */
export async function openIsolatedLogin({
  browser,
  url,
  match,
  pattern = DEFAULT_CALLBACK_PATTERN,
  extraHeaders,
  timeoutMs = 5 * 60_000,
  settleMs = 700,
  signal,
} = {}) {
  if (!browser?.path) throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）")

  const matcher = match instanceof RegExp ? new RegExp(match.source, match.flags.replace(/[gy]/g, "")) : null

  const profile = mkdtempSync(join(tmpdir(), "magpie-marvis-login-"))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--exclude-switches=enable-automation",
      `--user-agent=${CHROME_UA}`,
      "--lang=zh-CN",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: false },
  )

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true)
      let settled = false
      const done = (exited) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.removeListener("exit", onExit)
        child.removeListener("close", onExit)
        resolve(exited)
      }
      const onExit = () => done(true)
      const timer = setTimeout(() => done(false), timeoutMs)
      timer.unref?.()
      child.once("exit", onExit)
      child.once("close", onExit)
    })

  const cleanup = async () => {
    // Browser.close (sent from the CDP finally block) should already close every Edge/Chrome window.
    if (!(await waitForExit(1500))) {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
      if (!(await waitForExit(1500)) && process.platform === "win32" && child.pid) {
        try {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 5000,
          })
        } catch {
          /* best-effort cleanup of the browser process tree we spawned */
        }
        await waitForExit(1000)
      }
    }
    for (let i = 0; i < 15; i++) {
      try {
        if (!existsSync(profile)) return
        rmSync(profile, { recursive: true, force: true })
        if (!existsSync(profile)) return
      } catch {
        /* profile still locked while the browser exits */
      }
      await sleep(200)
    }
  }

  const deadline = Date.now() + timeoutMs

  try {
    let pageWs = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        if (pageWs) break
      } catch {
        /* browser still starting */
      }
      await sleep(300)
    }
    if (!pageWs) {
      throw new Error(
        "受控浏览器没有打开调试端口（可能是浏览器吞掉了 --remote-debugging-port，或安全软件拦截）。" +
          "请换一个 Chromium 内核浏览器，或改用「从本机 Marvis 导入」。",
      )
    }

    const ws = new WebSocket(pageWs)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
    })

    let nextId = 0
    const pending = new Map()

    const send = (method, params = {}, cmdTimeout = 10_000) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, cmdTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err)
        }
      })

    /** @type {{url:string, via:"fetch"|"network", resourceType:string} | null} */
    let hit = null
    let fetchArmed = false
    let fallbackRequestId = ""

    const fulfill = (requestId) =>
      send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responsePhrase: "OK",
        responseHeaders: [
          { name: "Content-Type", value: "text/html; charset=utf-8" },
          { name: "Cache-Control", value: "no-store" },
        ],
        body: Buffer.from(COMPLETE_PAGE, "utf8").toString("base64"),
      })

    const onMessage = (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }

      if (msg.id !== undefined) {
        const waiting = pending.get(msg.id)
        if (!waiting) return
        pending.delete(msg.id)
        clearTimeout(waiting.timer)
        if (msg.error) waiting.reject(new Error(msg.error.message || "CDP error"))
        else waiting.resolve(msg.result)
        return
      }

      if (msg.method === "Fetch.requestPaused") {
        const params = msg.params ?? {}
        const requestId = String(params.requestId ?? "")
        const u = String(params.request?.url ?? "")
        if (!requestId) return
        if (!isCallbackUrl(u, matcher)) {
          send("Fetch.continueRequest", { requestId }).catch(() => {})
          return
        }
        if (hit) {
          fulfill(requestId).catch(() => {})
          return
        }
        fulfill(requestId)
          .catch(() => {})
          .finally(() => {
            hit ??= { url: u, via: "fetch", resourceType: String(params.resourceType ?? "") }
          })
        return
      }

      if (msg.method === "Network.responseReceived" && !hit) {
        const params = msg.params ?? {}
        const kind = String(params.type ?? "")
        const u = String(params.response?.url ?? "")
        if (u && isCallbackUrl(u, matcher) && (kind === "Document" || kind === "Fetch" || kind === "XHR")) {
          fallbackRequestId = String(params.requestId ?? "")
          hit = { url: u, via: "network", resourceType: kind }
        }
      }
    }

    const failPending = () => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error("CDP 连接已关闭"))
        pending.delete(id)
      }
    }

    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", failPending)

    try {
      // Hooks must be installed before Page.navigate.
      await send("Network.enable").catch(() => {})
      await send("Network.setUserAgentOverride", {
        userAgent: CHROME_UA,
        acceptLanguage: "zh-CN,zh;q=0.9",
        platform: "Win32",
      }).catch(() => {})
      if (extraHeaders && Object.keys(extraHeaders).length > 0) {
        await send("Network.setExtraHTTPHeaders", { headers: extraHeaders }).catch(() => {})
      }
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})

      fetchArmed = await send("Fetch.enable", {
        patterns: [{ urlPattern: pattern, requestStage: "Request" }],
      })
        .then(() => true)
        .catch(() => false)

      await send("Page.navigate", { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("登录已取消")

        if (hit) {
          let body = ""
          if (hit.via === "network" && fallbackRequestId) {
            for (let i = 0; i < 10 && !body; i++) {
              try {
                const r = await send("Network.getResponseBody", { requestId: fallbackRequestId }, 5000)
                const raw = String(r?.body ?? "")
                body = r?.base64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw
              } catch {
                /* body not ready yet */
              }
              if (!body) await sleep(200)
            }
          }
          if (settleMs > 0) await sleep(settleMs)
          return {
            url: hit.url,
            body,
            browser: browser.name,
            intercepted: hit.via === "fetch",
          }
        }

        await sleep(120)
      }

      throw new Error(
        `等了 ${Math.round(timeoutMs / 1000)} 秒还没完成扫码授权。` +
          (fetchArmed ? "" : "（提示：这个浏览器不接受 CDP 请求拦截，换一个 Chromium 内核浏览器再试）") +
          "可以重新点一次登录，或改用「从本机 Marvis 导入」。",
      )
    } finally {
      // Ask the browser to close its own windows gracefully before dropping the CDP socket.
      if (ws.readyState === WebSocket.OPEN) {
        await Promise.race([
          send("Browser.close", {}, 2000).catch(() => {}),
          sleep(2000),
        ])
      }
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("close", failPending)
      failPending()
      try {
        ws.close()
      } catch {
        /* already closed */
      }
    }
  } finally {
    await cleanup()
  }
}

export const _internal = {
  WIN_EXES,
  CHROME_UA,
  CALLBACK_PATH,
  COMPLETE_PAGE,
  isCallbackUrl,
  freePort,
  dedupe,
  resetBrowserCache,
}
