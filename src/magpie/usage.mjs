// auth.usage: token wallet windows for the provider card.
// Upstream POST /v3/marvis_get_wallet returns { total_tokens, used_tokens, frozen_tokens, avail_tokens, total_cost, status }.
// Failures return { error, windows: [] } so magpie keeps the previous values.

import { QuotaShapeError, usage as buildUsage } from "../marvis/quota.mjs"
import { businessHeaders } from "../marvis/protocol.mjs"
import { BASE } from "../marvis/catalog.mjs"
import { redactText } from "../infra/redact.mjs"

const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

const fmt = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString("en-US") : "0")

/** Next reset time: token quota resets at Beijing midnight. */
export function nextResetAt(now = new Date()) {
  const CN_OFFSET_MS = 8 * 3600_000
  const cn = new Date(now.getTime() + CN_OFFSET_MS)
  const todayMidnightCn = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate()) - CN_OFFSET_MS
  const next = now.getTime() < todayMidnightCn ? todayMidnightCn : todayMidnightCn + 86_400_000
  return new Date(next).toISOString()
}

export function usageHook() {
  return async (getAuth) => {
    const auth = await getAuth()
    const meta = auth?.metadata ?? {}
    const acct = {
      openid: String(meta.openid ?? ""),
      accessToken: String(auth?.access ?? auth?.key ?? ""),
      guid: String(meta.guid ?? ""),
      loginType: String(meta.loginType ?? "1"),
    }
    if (!acct.accessToken || !acct.openid) {
      return { error: "尚未登录 Marvis", windows: [] }
    }

    let wallet
    try {
      const body = "{}"
      const res = await fetch(WALLET_URL, {
        method: "POST",
        headers: businessHeaders(acct, { query: body, method: "POST" }),
        body,
        signal: AbortSignal.timeout(15_000),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`)
      wallet = JSON.parse(text)?.data
      if (!wallet) throw new Error(`返回体没有 data：${text.slice(0, 200)}`)
    } catch (err) {
      return { error: `读取令牌钱包失败：${redactText(err?.message ?? err)}`, windows: [] }
    }

    const total = Number(wallet.total_tokens ?? 0)
    const used = Number(wallet.used_tokens ?? 0)
    const avail = Number(wallet.avail_tokens ?? Math.max(0, total - used))
    const frozen = Number(wallet.frozen_tokens ?? 0)
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(used) || used < 0 || !Number.isFinite(avail) || !Number.isFinite(frozen) || frozen < 0) {
      return { error: `令牌钱包数据无效（total_tokens=${String(wallet.total_tokens)}）`, windows: [] }
    }

    try {
      return buildUsage({
        plan: "Marvis 令牌",
        windows: [
          // Main window: amount + limit; buildUsage validates the spec and computes used for routing.
          {
            name: "令牌用量",
            amount: used,
            limit: total,
            unit: "tokens",
            resetsAt: nextResetAt(),
            display: `${fmt(avail)} 可用 / 共 ${fmt(total)}`,
          },
          // Frozen tokens only show on the card and never affect routing.
          ...(frozen > 0 ? [{ name: "冻结中", textOnly: true, display: `冻结 ${fmt(frozen)}` }] : []),
        ],
      })
    } catch (err) {
      if (err instanceof QuotaShapeError) {
        return { error: `令牌钱包数据格式异常：${redactText(err.message)}`, windows: [] }
      }
      throw err
    }
  }
}
