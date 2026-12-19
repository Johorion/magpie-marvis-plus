// Safe, read-only summary of marvis accounts stored in magpie's plugin-auth.json.
// Never returns access/refresh tokens, openids or raw guids.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function defaultAuthPath() {
  const configDir = process.env.MAGPIE_CONFIG || join(homedir(), ".config", "magpie")
  return join(configDir, "plugin-auth.json")
}

export function scanAccounts(authFile = defaultAuthPath(), now = Date.now()) {
  if (!existsSync(authFile)) {
    return { ok: false, error: `auth file not found: ${authFile}`, accountCount: 0, distinctGuids: 0, accounts: [], issues: [] }
  }
  let store
  try {
    store = JSON.parse(readFileSync(authFile, "utf8"))
  } catch {
    return { ok: false, error: "plugin-auth.json 无法解析", accountCount: 0, distinctGuids: 0, accounts: [], issues: [] }
  }

  const entries = Object.entries(store ?? {}).filter(([key]) => /^marvis(#|$)/.test(key))
  const issues = []
  const guids = new Set()
  const openids = new Set()
  const accounts = []

  for (const [key, value] of entries) {
    const meta = value?.metadata ?? {}
    const guid = String(meta.guid ?? "")
    const openid = String(meta.openid ?? "")
    const expiresAt = Number(value?.expires ?? 0)
    const guidValid = /^[0-9a-f]{32}$/i.test(guid)
    const hasAccess = typeof value?.access === "string" && value.access.length > 0
    const hasRefresh = typeof value?.refresh === "string" && value.refresh.length > 0
    const expired = Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt < now
    accounts.push({
      entry: key,
      accountId: value?.accountId ?? "",
      loginType: String(meta.loginType ?? ""),
      hasAccess,
      hasRefresh,
      guidValid,
      expiresAt: expiresAt > 0 ? new Date(expiresAt).toISOString() : null,
    })
    if (!hasAccess) issues.push(`${key}: 缺少 access`)
    if (!hasRefresh) issues.push(`${key}: 缺少 refresh`)
    if (!guidValid) issues.push(`${key}: 设备 guid 缺失或格式错误`)
    if (expired) issues.push(`${key}: 登录态已过期`)
    if (guid) {
      if (guids.has(guid)) issues.push(`${key}: 设备 guid 与其它账号重复（可能互相顶号）`)
      guids.add(guid)
    }
    if (openid) {
      if (openids.has(openid)) issues.push(`${key}: openid 重复`)
      openids.add(openid)
    }
  }

  if (entries.length === 0) issues.push("没有找到 marvis 账号")
  if (entries.length > 1 && guids.size !== entries.length) issues.push("多个账号的设备 guid 不唯一")

  return { ok: issues.length === 0, accountCount: entries.length, distinctGuids: guids.size, accounts, issues }
}
