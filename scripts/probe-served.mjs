#!/usr/bin/env node
// 探测每个模型槽位「上游实际路由到哪个模型快照」。
//
// 只读本机 magpie 的账号文件（plugin-auth.json），直接用插件自己的 llmHeaders() 打上游，
// 不经过 magpie、不改任何配置。用法：
//   node scripts/probe-served.mjs            # 每个账号 × 目录里每个槽位打一次
//   node scripts/probe-served.mjs --json     # 机器可读；退出码 2 = 有槽位被路由到别的模型
//
// 环境变量：MAGPIE_CONFIG=<magpie 配置目录>（默认 ~/.config/magpie）

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { BASE_V1, MODELS, expectedServedModel } from "../src/marvis/catalog.mjs"
import { llmHeaders } from "../src/marvis/protocol.mjs"

const TIMEOUT_MS = Number(process.env.MARVIS_PROBE_TIMEOUT_MS || 60000)
const JSON_OUT = process.argv.includes("--json")

function configDir() {
  return (
    process.env.MAGPIE_CONFIG ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "") ||
    join(process.env.HOME || homedir() || "/root", ".config", "magpie")
  )
}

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
      acct: {
        openid: meta.openid,
        accessToken: v.access,
        guid: meta.guid,
        loginType: meta.loginType,
      },
    })
  }
  return { file, list }
}

async function servedModel(acct, slot) {
  const res = await fetch(`${BASE_V1}/chat/completions`, {
    method: "POST",
    headers: await llmHeaders(acct, { scene: "agent_chat", agentTag: "main", model: slot }),
    body: JSON.stringify({
      model: slot,
      stream: true,
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) return { status: res.status, served: null, error: (await res.text()).slice(0, 160) }
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (let i = 0; i < 40; i += 1) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      const match = /"model"\s*:\s*"([^"]+)"/.exec(text)
      if (match) {
        await reader.cancel().catch(() => {})
        return { status: res.status, served: match[1], error: null }
      }
    }
  } finally {
    await reader?.cancel().catch(() => {})
  }
  return { status: res.status, served: null, error: "响应里没有 model 字段" }
}

const { file, list } = accounts()
if (list.length === 0) {
  console.error(`没有找到 marvis 账号：${file}`)
  process.exit(1)
}

const results = []
let mismatches = 0
for (const { accountId, acct } of list) {
  for (const model of MODELS) {
    const r = await servedModel(acct, model.slot)
    const expected = expectedServedModel(model.slot)
    const ok = !r.served || r.served === model.slot || r.served === model.id || r.served === expected
    if (!ok) mismatches += 1
    results.push({
      accountId,
      id: model.id,
      slot: model.slot,
      status: r.status,
      served: r.served,
      expected,
      mismatch: !ok,
      error: r.error,
    })
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify({ accounts: list.length, mismatches, results }, null, 2))
} else {
  for (const r of results) {
    console.log(
      `${r.accountId} | ${r.id} | slot=${r.slot} | status=${r.status} | served=${r.served ?? r.error ?? "-"}${r.mismatch ? " | MISMATCH" : ""}`,
    )
  }
  console.log(`\n${list.length} 个账号 · ${results.length} 次探测 · ${mismatches} 个不一致`)
}
process.exit(mismatches > 0 ? 2 : 0)
