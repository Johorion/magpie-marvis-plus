// Manual self-check for isolated login browser cleanup.
// Spawns a real local browser against a loopback-only page; no external network or credentials.
// Verifies both the timeout path and the intercepted-callback success path close the browser
// and remove the temporary profile directory.

import http from "node:http"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { findBrowser, openIsolatedLogin, resetBrowserCache } from "../src/marvis/browser.mjs"

function leftoverProfiles() {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith("magpie-marvis-login-"))
  } catch {
    return []
  }
}

resetBrowserCache()
const browser = findBrowser()
if (!browser) {
  console.log(JSON.stringify({ ok: false, error: "no Chromium browser found" }))
  process.exit(1)
}

let server = null
let ok = true
const results = {}

try {
  try {
    await openIsolatedLogin({ browser, url: "about:blank", timeoutMs: 1200, settleMs: 0 })
    results.timeoutPath = "unexpected success"
    ok = false
  } catch {
    results.timeoutPath = "closed-on-timeout"
  }

  server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" })
    res.end("<script>setTimeout(()=>fetch('/marvis_oauth?code=abc'),100)</script>")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const hit = await openIsolatedLogin({
    browser,
    url: `http://127.0.0.1:${port}/`,
    match: /marvis_oauth\?code=/,
    timeoutMs: 10_000,
    settleMs: 50,
  })
  results.successPath = { intercepted: hit.intercepted, hasCode: hit.url.includes("code=abc") }
  if (!hit.intercepted || !hit.url.includes("code=abc")) ok = false
} catch (err) {
  results.error = String(err?.message ?? err)
  ok = false
} finally {
  if (server) server.close()
}

// Give the browser a brief moment to release profile locks.
await new Promise((resolve) => setTimeout(resolve, 600))
results.leftoverProfiles = leftoverProfiles()
if (results.leftoverProfiles.length > 0) ok = false
console.log(JSON.stringify({ ok, browser: browser.name, ...results }))
process.exit(ok ? 0 : 1)
