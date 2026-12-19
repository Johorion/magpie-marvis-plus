// Shared-lane request pacing, concurrency limits and risk cooldown for Marvis.

import test from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_RECOVERY_SUCCESSES,
  DEFAULT_RISK_COOLDOWN_MS,
  RiskCooldownError,
  createRequestGate,
  retryAfterMsOf,
} from "../../src/marvis/request-gate.mjs"

/** A clock whose sleeps only advance time, so timeout-based polling costs nothing. */
function fakeClock(start = 1000) {
  let clock = start
  const sleeps = []
  return {
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    advance: (ms) => {
      clock += ms
    },
    get value() {
      return clock
    },
    sleeps,
  }
}

test("defaults: two requests per lane, one-minute first cooldown, group helper", () => {
  assert.equal(DEFAULT_MIN_INTERVAL_MS, 250)
  assert.equal(DEFAULT_RISK_COOLDOWN_MS, 60_000)
  assert.equal(DEFAULT_MAX_IN_FLIGHT, 2)
  assert.equal(DEFAULT_RECOVERY_SUCCESSES, 3)
  const gate = createRequestGate({ maxInFlight: 2, now: () => 0 })
  assert.equal(gate.snapshot("a").maxInFlight, 2)
  assert.equal(gate.inFlight("a"), 0)
  assert.deepEqual(gate.groups(), [], "lanes appear on first use")
  assert.equal(gate.allowedNow("a"), 2, "a calm lane takes two requests at once")
  assert.deepEqual(gate.groups(), ["a"])
})

test("a lane takes up to its ceiling in flight, then turns extra requests away", async () => {
  const clock = fakeClock()
  const gate = createRequestGate({ minIntervalMs: 0, maxInFlight: 2, now: clock.now, sleep: clock.sleep })
  const a = await gate.acquire("exit:a")
  const b = await gate.acquire("exit:a")
  assert.equal(gate.inFlight("exit:a"), 2)
  assert.equal(gate.allowedNow("exit:a"), 2)
  // The third request waits for a free slot; it is refused the moment the lane says it is full.
  let settled = null
  const third = gate.acquire("exit:a").catch((err) => {
    settled = err
  })
  await new Promise((resolve) => setImmediate(resolve))
  gate.noteBurst("exit:a")
  await third
  assert.ok(settled instanceof RiskCooldownError, `third request refused: ${settled?.name}`)
  a.release()
  assert.equal(gate.inFlight("exit:a"), 1)
  b.release()
  assert.equal(gate.inFlight("exit:a"), 0)
})

test("lanes are independent: one exit's risk does not stop another exit", async () => {
  const clock = fakeClock()
  const gate = createRequestGate({
    minIntervalMs: 0,
    maxInFlight: 2,
    riskCooldownMs: 1000,
    maxRiskCooldownMs: 4000,
    now: clock.now,
    sleep: clock.sleep,
  })
  const applied = gate.noteRisk("exit:a", 0)
  assert.equal(applied, 1000)
  assert.equal(gate.riskRemaining("exit:a"), 1000)
  assert.equal(gate.riskRemaining("exit:b"), 0, "another exit stays clear")
  await assert.rejects(gate.acquire("exit:a"), RiskCooldownError)
  const other = await gate.acquire("exit:b")
  other.release()
  assert.equal(gate.riskRemaining("exit:a"), 1000, "use of another exit does not shorten it")
})

test("a burst of risk codes counts once; a blocked probe halves again", async () => {
  const clock = fakeClock(10_000)
  const gate = createRequestGate({
    minIntervalMs: 0,
    riskCooldownMs: 1000,
    maxRiskCooldownMs: 8000,
    now: clock.now,
    sleep: clock.sleep,
  })
  // Two requests hit the risk in the same wave: the first halves the lane and arms the cooldown,
  // the second only extends the window to the same base cooldown.
  assert.equal(gate.noteRisk("exit:a"), 1000)
  assert.equal(gate.snapshot("exit:a").limit, Math.floor(DEFAULT_MAX_IN_FLIGHT / 2))
  assert.equal(gate.noteBurst("exit:a"), 1000, "same wave does not double the cooldown")
  // A probe that is blocked again inside the streak window: the record halves and the wait doubles.
  clock.advance(10 * 60_000)
  assert.equal(gate.noteRisk("exit:a"), 2000)
  assert.equal(gate.snapshot("exit:a").limit, 1, "one slot left after the lane is hit again")
})

test("maxRemaining and riskStreakOf report the worst lane", () => {
  const clock = fakeClock(0)
  const gate = createRequestGate({
    minIntervalMs: 0,
    riskCooldownMs: 1000,
    maxRiskCooldownMs: 8000,
    now: clock.now,
    sleep: clock.sleep,
  })
  gate.noteRisk("exit:a")
  gate.noteRisk("exit:b")
  gate.noteRisk("exit:b")
  assert.equal(gate.maxRemaining(["exit:a", "exit:b"]), 2000, "the lane hit twice is the one that counts")
  assert.equal(gate.riskStreakOf(["exit:a", "exit:b"]), 2)
  assert.equal(gate.riskStreakOf(["exit:a"]), 1)
})

test("after a cooldown the lane starts one request at a time until it recovers", async () => {
  const clock = fakeClock(0)
  const gate = createRequestGate({
    minIntervalMs: 0,
    maxInFlight: 2,
    recoverySuccesses: 2,
    riskCooldownMs: 100,
    maxRiskCooldownMs: 1000,
    now: clock.now,
    sleep: clock.sleep,
    ceilingRecoverMs: 60_000,
  })
  gate.noteRisk("exit:a")
  assert.equal(gate.allowedNow("exit:a"), 1, "one probe at a time when the lane has just been hit")
  clock.advance(150)
  gate.noteSuccess("exit:a")
  assert.equal(gate.allowedNow("exit:a"), 1)
  gate.noteSuccess("exit:a")
  assert.equal(gate.allowedNow("exit:a"), 2, "two clean answers give the second slot back")
})

test("Retry-After of a burst is respected without piling backoff steps", () => {
  const clock = fakeClock(1000)
  const gate = createRequestGate({
    minIntervalMs: 0,
    riskCooldownMs: 1000,
    maxRiskCooldownMs: 5000,
    now: clock.now,
    sleep: clock.sleep,
  })
  assert.equal(gate.noteRisk("exit:a", 3000), 3000, "upstream asks for longer than the base cooldown")
  assert.equal(gate.noteBurst("exit:a", 3000), 3000, "burst keeps the same window")
  clock.advance(52_000)
  assert.equal(gate.noteRisk("exit:a", 999_999), 5000, "a blocked probe is capped")
})

test("retryAfterMsOf parses delay-seconds, decimals and HTTP dates", () => {
  const now = Date.UTC(2026, 11, 17, 12, 0, 0)
  assert.equal(retryAfterMsOf("120", () => now), 120_000)
  assert.equal(retryAfterMsOf(" 1.5 ", () => now), 1500)
  assert.equal(retryAfterMsOf("0", () => now), 0)
  assert.equal(retryAfterMsOf("-3", () => now), 0)
  assert.equal(retryAfterMsOf("Wed, 21 Oct 2015 07:28:00 GMT", () => now), 0, "past HTTP date is already expired")
  assert.equal(retryAfterMsOf(new Date(now + 30_000).toUTCString(), () => now), 30_000)
  for (const value of [null, undefined, "", "soon", "NaN"]) {
    assert.equal(retryAfterMsOf(value, () => now), 0)
  }
})

test("env overrides clamp to sane values", () => {
  const old = { ...process.env }
  try {
    process.env.MARVIS_MIN_INTERVAL_MS = "123"
    process.env.MARVIS_RISK_COOLDOWN_MS = "4567"
    process.env.MARVIS_MAX_IN_FLIGHT = "4"
    const gate = createRequestGate({ now: () => 0 })
    assert.equal(gate.snapshot().minIntervalMs, 123)
    assert.equal(gate.snapshot().riskCooldownMs, 4567)
    assert.equal(gate.snapshot().maxInFlight, 4)
    assert.equal(gate.allowedNow("a"), 4, "a calm lane takes the configured ceiling")
    // 0 is not a sane limit; the documented floor is one request, not an invalid lane.
    process.env.MARVIS_MAX_IN_FLIGHT = "0"
    assert.equal(createRequestGate({ now: () => 0 }).snapshot().maxInFlight, 1)
  } finally {
    process.env = old
  }
})
