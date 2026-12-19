// Request pacing, concurrency and risk cooldown for the Marvis plugin.
//
// Why one shared lane: upstream names the risk in its own words — requests are hit by the
// device fingerprint / exit check. All accounts of one plugin instance share the same device
// and network exit, so one account's risk must pause the rest as well.
//
// Each lane has:
//   - a concurrency limit (one request has a slot from start until its response body ends),
//   - a minimum spacing between request starts,
//   - a risk streak and a cooldown window armed by 4100404.
// A cooldown halves the lane for a while (adaptive concurrency): one request at a time,
// double spacing, then an additive climb back to the ceiling after consecutive successes.
// The ceiling itself shrinks by half across cooldowns while a lane keeps getting hit, and
// recovers by one step at a time after a quiet window. A risk-blocked response is not
// retried blindly: the lane waits until its cooldown ends, then makes one probe attempt,
// and only resumes the record on a 200.

function waitReal(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

export const DEFAULT_MIN_INTERVAL_MS = 250
export const DEFAULT_RISK_COOLDOWN_MS = 60_000
export const DEFAULT_MAX_RISK_COOLDOWN_MS = 10 * 60_000
/** Requests one account may have out at once. */
export const DEFAULT_MAX_IN_FLIGHT = 2
/** Consecutive successes that earn one more slot back after a cooldown. */
export const DEFAULT_RECOVERY_SUCCESSES = 3
/** Quiet time after a cooldown before the ceiling starts climbing back. */
export const DEFAULT_CEILING_RECOVER_MS = 10 * 60_000
/** A risk block this long after the last one starts a fresh streak instead of extending it. */
export const DEFAULT_STREAK_RESET_MS = 30 * 60_000

const SHARED_GROUP = "shared"

/** Raised when the account's cooldown is active; the loader answers 503 without going upstream. */
export class RiskCooldownError extends Error {
  constructor(remainingMs, group = "") {
    super("risk cooldown active")
    this.name = "RiskCooldownError"
    this.remainingMs = remainingMs
    this.group = group
  }
}

/**
 * Parse an upstream `Retry-After` header value into milliseconds.
 * Accepts delay-seconds (integer or decimal) and HTTP-date; anything else yields 0.
 */
export function retryAfterMsOf(value, now = Date.now) {
  if (value === null || value === undefined) return 0
  const text = String(value).trim()
  if (!text) return 0
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text)
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 0
  }
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - now()) : 0
}

/**
 * @param {object} [options]
 * @param {number} [options.minIntervalMs] base spacing between request starts on one lane
 * @param {number} [options.riskCooldownMs] first local cooldown after a risk block
 * @param {number} [options.maxRiskCooldownMs] cap for the cooldown and the adaptive ceiling
 * @param {number} [options.maxInFlight] requests one lane may have out at once
 * @param {(group: string) => number} [options.concurrencyOf] ceiling per group; defaults to maxInFlight
 * @param {(group: string) => number} [options.inFlightOf] current in-flight for a group
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 */
export function createRequestGate(overrides = {}) {
  // Read one at a time, not inside the parameter list: a destructuring default still evaluates
  // later parameters when an earlier one was passed, so `MARVIS_MAX_IN_FLIGHT=0` would leak.
  const minIntervalMs = overrides.minIntervalMs ?? envNumber("MARVIS_MIN_INTERVAL_MS", DEFAULT_MIN_INTERVAL_MS)
  const riskCooldownMs = overrides.riskCooldownMs ?? envNumber("MARVIS_RISK_COOLDOWN_MS", DEFAULT_RISK_COOLDOWN_MS)
  const maxRiskCooldownMs =
    overrides.maxRiskCooldownMs ?? envNumber("MARVIS_RISK_COOLDOWN_MAX_MS", DEFAULT_MAX_RISK_COOLDOWN_MS)
  const maxInFlight = Math.max(
    1,
    overrides.maxInFlight ?? envNumber("MARVIS_MAX_IN_FLIGHT", DEFAULT_MAX_IN_FLIGHT),
  )
  const recoverySuccesses = Math.max(
    1,
    overrides.recoverySuccesses ?? envNumber("MARVIS_RECOVERY_SUCCESSES", DEFAULT_RECOVERY_SUCCESSES),
  )
  const ceilingRecoverMs =
    overrides.ceilingRecoverMs ?? envNumber("MARVIS_CEILING_RECOVER_MS", DEFAULT_CEILING_RECOVER_MS)
  const streakResetMs = overrides.streakResetMs ?? envNumber("MARVIS_STREAK_RESET_MS", DEFAULT_STREAK_RESET_MS)
  const concurrencyOf = overrides.concurrencyOf ?? (() => maxInFlight)
  const now = overrides.now ?? Date.now
  const sleep = overrides.sleep ?? ((ms) => waitReal(ms))
  /** @type {Map<string, object>} */
  const lanes = new Map()

  function ceilingFor(group) {
    const value = Number(concurrencyOf(group))
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : maxInFlight
  }

  function laneOf(group) {
    let lane = lanes.get(group)
    if (!lane) {
      const ceiling = ceilingFor(group)
      lane = {
        group,
        active: 0,
        lastStartAt: -Infinity,
        riskUntil: 0,
        riskStreak: 0,
        riskLastAt: 0,
        // Slots this lane may use right now. It starts at the ceiling, halves on a risk block,
        // and earns one slot back per `recoverySuccesses` clean answers (or on the quiet clock).
        limit: ceiling,
        successes: 0,
        lastCutAt: 0,
        waiters: [],
      }
      lanes.set(group, lane)
    }
    return lane
  }

  /** Requests this lane allows right now (at least one, never above its ceiling). */
  function allowedOf(lane) {
    return Math.max(1, Math.min(ceilingFor(lane.group), lane.limit))
  }

  /** Give one slot back after the lane has been quiet for a while, without any risk. */
  function heal(lane) {
    if (!lane.limit) return
    const at = now()
    if (lane.riskUntil > at) return
    if (at - Math.max(lane.riskLastAt, lane.lastCutAt) < ceilingRecoverMs) return
    if (lane.limit >= ceilingFor(lane.group)) return
    lane.limit += 1
    lane.lastCutAt = at
    wake(lane)
  }

  function wake(lane) {
    if (!lane.waiters.length) return
    const at = now()
    const blocked = lane.riskUntil - at
    if (blocked > 0) {
      // Requests already waiting for a slot are told at once; the gateway can try another account.
      for (const waiter of [...lane.waiters]) {
        const index = lane.waiters.indexOf(waiter)
        if (index >= 0) lane.waiters.splice(index, 1)
        waiter.signal?.removeEventListener?.("abort", waiter.onAbort)
        waiter.reject(new RiskCooldownError(blocked, lane.group))
      }
      return
    }
    const limit = allowedOf(lane)
    while (lane.waiters.length && lane.active < limit) {
      const waiter = lane.waiters.shift()
      clearTimeout(waiter.timer)
      waiter.signal?.removeEventListener?.("abort", waiter.onAbort)
      // The waiter re-checks the lane itself: spacing and the slot are taken in acquireSlot.
      waiter.resolve()
    }
  }

  function release(lane) {
    lane.active = Math.max(0, (lane.active ?? 0) - 1)
    wake(lane)
  }

  /**
   * Take a slot on this lane, waiting for spacing and for a free slot. A cooldown that is armed
   * throws RiskCooldownError at once so the gateway can try another account.
   *
   * @returns {Promise<{ waitMs: number, release: () => void }>}
   */
  async function acquireSlot(group, { signal } = {}) {
    const lane = laneOf(group)
    let waited = 0
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted")
      heal(lane)
      const blocked = lane.riskUntil - now()
      if (blocked > 0) throw new RiskCooldownError(blocked, group)
      if (lane.active < allowedOf(lane)) {
        // Spacing between starts, kept per lane.
        const wait = Math.max(0, lane.lastStartAt + minIntervalMs - now())
        if (wait > 0) {
          await sleepWithSignal(wait, signal)
          waited += wait
          continue
        }
        lane.active = (lane.active ?? 0) + 1
        lane.lastStartAt = now()
        return { waitMs: waited, release: () => release(lane) }
      }
      await waitForSlot(lane, signal)
    }
  }

  function waitForSlot(lane, signal) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null }
      waiter.onAbort = () => {
        const index = lane.waiters.indexOf(waiter)
        if (index >= 0) lane.waiters.splice(index, 1)
        reject(signal.reason ?? new Error("aborted"))
      }
      signal?.addEventListener?.("abort", waiter.onAbort, { once: true })
      lane.waiters.push(waiter)
    })
  }

  // Signals rarely matter here (the host cancels before this point), so the gate's own sleep is
  // used as it is; only an already-aborted signal is turned away.
  function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"))
    return sleep(ms)
  }

  return {
    /** Remaining cooldown for one lane in milliseconds (0 when clear). */
    riskRemaining(group = SHARED_GROUP) {
      const lane = lanes.get(group)
      return lane ? Math.max(0, lane.riskUntil - now()) : 0
    },

    /**
     * Record a risk-block response; returns the cooldown applied in milliseconds.
     * An upstream Retry-After can lengthen the local cooldown, capped at maxRiskCooldownMs.
     */
    noteRisk(group = SHARED_GROUP, retryAfterMs = 0) {
      const lane = laneOf(group)
      const at = now()
      if (at - lane.riskLastAt > streakResetMs) lane.riskStreak = 0
      lane.riskStreak += 1
      lane.riskLastAt = at
      // Each risk block halves this lane's slots: a lane that keeps getting hit stays at one.
      lane.limit = Math.max(1, Math.floor(lane.limit / 2))
      lane.lastCutAt = at
      lane.successes = 0
      const base = Math.max(0, riskCooldownMs)
      const cap = Math.max(base, maxRiskCooldownMs)
      const backoff = Math.min(cap, base * 2 ** (lane.riskStreak - 1))
      const requested = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(cap, Math.ceil(retryAfterMs)) : 0
      const cooldown = Math.max(backoff, requested)
      lane.riskUntil = Math.max(lane.riskUntil, at + cooldown)
      wake(lane)
      return Math.max(0, lane.riskUntil - at)
    },

    /**
     * A risk code that belongs to a burst already in flight: the lane is busy, the problem is not
     * new. The first code of a wave cuts the ceiling (noteRisk); this one only extends the window.
     */
    noteBurst(group = SHARED_GROUP, retryAfterMs = 0) {
      const lane = laneOf(group)
      const at = now()
      const base = Math.max(0, riskCooldownMs)
      const cap = Math.max(base, maxRiskCooldownMs)
      const requested = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(cap, Math.ceil(retryAfterMs)) : 0
      const cooldown = Math.max(base, requested)
      lane.riskUntil = Math.max(lane.riskUntil, at + cooldown)
      wake(lane)
      return Math.max(0, lane.riskUntil - at)
    },

    /** Record a successful upstream response; climbs back one slot per `recoverySuccesses`. */
    noteSuccess(group = SHARED_GROUP) {
      const lane = laneOf(group)
      lane.riskStreak = 0
      lane.successes += 1
      heal(lane)
      if (lane.successes >= recoverySuccesses && lane.limit < ceilingFor(group)) {
        lane.limit += 1
        lane.successes = 0
      }
      wake(lane)
    },

    /** Record any non-risk upstream answer (4xx other than the risk code): the lane is alive. */
    noteActivity(group = SHARED_GROUP) {
      const lane = laneOf(group)
      heal(lane)
    },

    /** Take a slot. See acquireSlot above. */
    acquire: (group = SHARED_GROUP, options) => acquireSlot(group, options),

    /** Combined in-flight over every lane of an exit group (spacing still applies). */
    inFlight(group = SHARED_GROUP) {
      return lanes.get(group)?.active ?? 0
    },

    /** Requests this lane may have out right now. */
    allowedNow(group) {
      return allowedOf(laneOf(group))
    },

    /** Newest risk streak across the given lanes (0 when the device is calm). */
    riskStreakOf(groups) {
      let max = 0
      for (const group of groups) max = Math.max(max, lanes.get(group)?.riskStreak ?? 0)
      return max
    },

    /** Lanes this gate knows about (for "is there any spare capacity" checks). */
    groups() {
      return [...lanes.keys()]
    },

    /** Longest remaining cooldown across the given lanes. */
    maxRemaining(groups) {
      let max = 0
      for (const group of groups) max = Math.max(max, this.riskRemaining(group))
      return max
    },

    /** Test/diagnostic helper: clear all pacing and cooldown state. */
    reset() {
      lanes.clear()
    },

    snapshot(group = SHARED_GROUP) {
      const lane = lanes.get(group)
      return {
        minIntervalMs,
        riskCooldownMs,
        maxRiskCooldownMs,
        maxInFlight,
        lastStartAt: lane?.lastStartAt ?? -Infinity,
        riskUntil: lane?.riskUntil ?? 0,
        riskStreak: lane?.riskStreak ?? 0,
        limit: lane?.limit ?? null,
        allowed: lane ? allowedOf(lane) : null,
        active: lane?.active ?? 0,
      }
    },
  }
}
