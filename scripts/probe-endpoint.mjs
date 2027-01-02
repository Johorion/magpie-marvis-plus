#!/usr/bin/env node
// Probe each Marvis account's endpoint tier and write marvis-plus-endpoint.json.
//
//   node scripts/probe-endpoint.mjs           # all accounts, human readable
//   node scripts/probe-endpoint.mjs --json    # machine readable
//
// Tiers: chat (v1 chat/completions 200) -> messages (only v1/messages 200) -> blocked.
// The loader reads the state file per request: only "chat" accounts use /v1/chat/completions;
// everything else is sent to /v1/messages with the same headers and OpenAI-shaped body.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { configDir, probeAll } from "../src/marvis/endpoint.mjs"

const JSON_OUT = process.argv.includes("--json")

function accounts() {
  const file = join(configDir(), "plugin-auth.json")
  let json = null
  try {
    json = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return { file, list: [] }
  }
  const list = []
  for (const [key, v] of Object.entries(json ?? {})) {
    if (!key.startsWith("marvis") || !v || typeof v !== "object") continue
    const meta = v.metadata ?? {}
    if (!meta.openid || !v.access) continue
    list.push({
      key,
      accountId: v.accountId || meta.nickname || key,
      openid: meta.openid,
      acct: { openid: meta.openid, accessToken: v.access, guid: meta.guid, loginType: meta.loginType },
    })
  }
  return { file, list }
}

const { file, list } = accounts()
if (list.length === 0) {
  console.error(`没有找到 marvis 账号：${file}`)
  process.exit(1)
}

const results = await probeAll(list)

if (JSON_OUT) {
  console.log(JSON.stringify({ file, results }, null, 2))
} else {
  for (const r of results) {
    console.log(
      `${r.accountId} | endpoint=${r.endpoint} | chatStatus=${r.chatStatus}${r.slot ? ` | slot=${r.slot}` : ""}`,
    )
  }
  console.log(`\n${results.length} 个账号 · 端点状态已写入 ${configDir()}`)
}

process.exit(results.some((r) => r.endpoint === "blocked") ? 2 : 0)
