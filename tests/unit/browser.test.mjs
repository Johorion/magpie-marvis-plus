// Pure helpers around isolated browser discovery and OAuth callback detection.

import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"

import {
  COMPLETE_PAGE,
  browserCandidates,
  findBrowser,
  isCallbackUrl,
  resetBrowserCache,
} from "../../src/marvis/browser.mjs"

test("isCallbackUrl recognizes matcher regex and exact callback path with code/error", () => {
  assert.equal(isCallbackUrl("https://x.test/marvis_oauth?x=1", /marvis_oauth/), true)
  assert.equal(isCallbackUrl("https://x.test/anything", /nomatch/), false)
  assert.equal(isCallbackUrl("https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?code=abc", null), true)
  assert.equal(isCallbackUrl("https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?error=1", null), true)
  assert.equal(isCallbackUrl("https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth", null), false)
  assert.equal(isCallbackUrl("", null), false)
  assert.equal(isCallbackUrl("not a url marvis_client_login/marvis_oauth?code=1", null), false)
})

test("COMPLETE_PAGE is a static completion page with no external resources", () => {
  assert.match(COMPLETE_PAGE, /授权完成/)
  assert.match(COMPLETE_PAGE, /<!doctype html>/i)
  assert.equal(/https?:\/\//.test(COMPLETE_PAGE), false)
})

test("browserCandidates on win32 dedupes and includes registry and standard paths", () => {
  const env = {
    LOCALAPPDATA: "C:\\Local",
    APPDATA: "C:\\Roaming",
    PROGRAMFILES: "C:\\PF",
    "PROGRAMFILES(X86)": "C:\\PF86",
  }
  const lookup = (exe) => (exe === "chrome.exe" ? "C:\\Custom\\chrome.exe" : "")
  const list = browserCandidates({ platform: "win32", env, lookup })
  assert.equal(list[0].name, "chrome")
  assert.equal(list[0].path, "C:\\Custom\\chrome.exe")
  assert.equal(new Set(list.map((x) => x.path.toLowerCase())).size, list.length)
  assert.ok(list.some((x) => x.name === "Edge" && x.path.endsWith("msedge.exe")))
  assert.ok(list.some((x) => x.path === join("C:\\Local", "Google", "Chrome", "Application", "chrome.exe")))
})

test("browserCandidates on darwin and linux returns non-empty ordered candidates", () => {
  const mac = browserCandidates({ platform: "darwin", env: {} })
  assert.equal(mac[0].name, "Chrome")
  assert.ok(mac.some((x) => x.name === "Edge"))
  const linux = browserCandidates({ platform: "linux", env: { HOME: "/home/u" } })
  assert.equal(linux[0].path, join("/home/u", ".config/google-chrome/chrome"))
})

test("findBrowser caches the first existing candidate until resetBrowserCache", () => {
  resetBrowserCache()
  const first = findBrowser({
    platform: "linux",
    env: { HOME: "/home/u" },
    exists: (p) => p.includes("chromium"),
  })
  assert.equal(first.name, "Chromium")
  const cached = findBrowser({
    platform: "linux",
    env: { HOME: "/home/u" },
    exists: () => false,
  })
  assert.equal(cached, first, "result is cached per process")
  resetBrowserCache()
  const none = findBrowser({ platform: "linux", env: { HOME: "/home/u" }, exists: () => false })
  assert.equal(none, null)
})
