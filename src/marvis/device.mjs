// Virtual devices: one device guid per account so logins do not invalidate each other.

import { randomBytes } from "node:crypto"

/** Generate a 32-character lowercase hex device guid (same shape as Marvis svid). */
export function newDeviceGuid() {
  return randomBytes(16).toString("hex")
}

/**
 * Bounded state -> guid map for an in-flight authorization.
 *
 * @param {{ ttlMs?: number, now?: () => number }} [opts]
 */
export function createDeviceRegistry({ ttlMs = 10 * 60_000, now = Date.now } = {}) {
  /** @type {Map<string, { guid: string, at: number }>} */
  const map = new Map()

  const prune = () => {
    const t = now()
    for (const [k, v] of map) {
      if (t - v.at > ttlMs) map.delete(k)
    }
  }

  return {
    remember(state, guid) {
      if (!state || !guid) return
      prune()
      map.set(String(state), { guid: String(guid), at: now() })
    },

    /** Take and remove the guid for a state (one-shot). */
    take(state) {
      if (!state) return ""
      prune()
      const hit = map.get(String(state))
      if (!hit) return ""
      map.delete(String(state))
      return hit.guid
    },

    get size() {
      prune()
      return map.size
    },
  }
}

/** Extract the OAuth state parameter from a URL; empty string on invalid input. */
export function stateOfUrl(url) {
  try {
    return new URL(String(url)).searchParams.get("state") ?? ""
  } catch {
    return ""
  }
}
