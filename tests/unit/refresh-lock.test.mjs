// Refresh concurrency lock: single flight, replay, failure not cached.

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"

import { createRefreshLock } from "../../src/marvis/refresh-lock.mjs"

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("createRefreshLock validates replayMs", () => {
  assert.equal(typeof createRefreshLock(), "object")
  assert.equal(typeof createRefreshLock({ replayMs: 0 }), "object")
  for (const replayMs of [-1, NaN, Infinity, "10", null, {}]) {
    assert.throws(() => createRefreshLock({ replayMs }), TypeError, JSON.stringify(replayMs))
  }
})

test("run validates key and fn", async () => {
  const lock = createRefreshLock()
  for (const key of ["", "   ", undefined, null, 42]) {
    assert.throws(() => lock.run(key, async () => 1), TypeError, JSON.stringify(key))
  }
  assert.throws(() => lock.run("k", "not a fn"), TypeError)
  assert.throws(() => lock.run("k", null), TypeError)
  assert.throws(() => lock.clear(""), TypeError)
  assert.throws(() => lock.clear(undefined), TypeError)
})

test("concurrent calls for the same key share one execution and one result", async () => {
  const lock = createRefreshLock()
  const gate = deferred()
  let calls = 0
  const p1 = lock.run("k1", async () => {
    calls += 1
    await gate.promise
    return { access: "new", nested: { n: 1 } }
  })
  const p2 = lock.run("k1", async () => {
    calls += 1
    return { access: "second" }
  })
  assert.equal(p1, p2, "second caller receives the in-flight promise")
  assert.equal(lock.pending, 1)
  assert.equal(lock.size, 0, "success is not replayed until it completes")
  gate.resolve()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(calls, 1, "fn ran exactly once")
  assert.deepEqual(r1, { access: "new", nested: { n: 1 } })
  assert.equal(r1, r2, "same resolved object replayed to both callers")
  assert.equal(lock.pending, 0)
  assert.equal(lock.size, 1)
})

test("successful result is replayed to later callers without re-running fn", async () => {
  const lock = createRefreshLock({ replayMs: 60_000 })
  let calls = 0
  const first = await lock.run("k2", async () => {
    calls += 1
    return "first-value"
  })
  const second = await lock.run("k2", async () => {
    calls += 1
    return "second-value"
  })
  assert.equal(first, "first-value")
  assert.equal(second, "first-value")
  assert.equal(calls, 1)
  assert.equal(lock.size, 1)
})

test("clear() drops the replay cache so the next call runs fn again", async () => {
  const lock = createRefreshLock()
  let calls = 0
  const first = await lock.run("k3", async () => ++calls)
  assert.equal(first, 1)
  assert.equal(lock.size, 1)
  lock.clear("k3")
  assert.equal(lock.size, 0)
  const second = await lock.run("k3", async () => ++calls)
  assert.equal(second, 2)
  assert.equal(calls, 2)
  lock.clear("k3")
  lock.clear("never-used")
})

test("clear() during an in-flight run keeps the single-flight promise", async () => {
  const lock = createRefreshLock()
  const gate = deferred()
  let calls = 0
  const p1 = lock.run("k4", async () => {
    calls += 1
    await gate.promise
    return "v"
  })
  assert.equal(lock.pending, 1)
  lock.clear("k4")
  const p2 = lock.run("k4", async () => {
    calls += 1
    return "other"
  })
  assert.equal(p1, p2)
  gate.resolve()
  assert.equal(await p1, "v")
  assert.equal(calls, 1)
  assert.equal(lock.pending, 0)
  assert.equal(lock.size, 1)
})

test("failures are not cached; a later call retries and can succeed", async () => {
  const lock = createRefreshLock()
  let calls = 0
  await assert.rejects(
    () =>
      lock.run("k5", async () => {
        calls += 1
        throw new Error("boom")
      }),
    /boom/,
  )
  assert.equal(calls, 1)
  assert.equal(lock.pending, 0)
  assert.equal(lock.size, 0, "failed refresh must not enter replay cache")
  const value = await lock.run("k5", async () => {
    calls += 1
    return "recovered"
  })
  assert.equal(value, "recovered")
  assert.equal(calls, 2)
  assert.equal(lock.size, 1)
})

test("concurrent failure is shared by all callers and leaves no pending entry", async () => {
  const lock = createRefreshLock()
  const gate = deferred()
  let calls = 0
  const fn = async () => {
    calls += 1
    await gate.promise
    throw new Error("upstream down")
  }
  const p1 = lock.run("k6", fn)
  const p2 = lock.run("k6", fn)
  assert.equal(p1, p2)
  gate.resolve()
  await assert.rejects(p1, /upstream down/)
  await assert.rejects(p2, /upstream down/)
  assert.equal(calls, 1)
  assert.equal(lock.pending, 0)
  assert.equal(lock.size, 0)
})

test("replayMs 0 means no replay; sweep removes expired replay entries", async () => {
  const lock = createRefreshLock({ replayMs: 0 })
  let calls = 0
  assert.equal(await lock.run("k7", async () => ++calls), 1)
  assert.equal(lock.size, 1)
  assert.ok(lock.sweep() >= 1, "entry with replayMs 0 is immediately expired")
  assert.equal(await lock.run("k7", async () => ++calls), 2)
  assert.equal(calls, 2)
})

test("replay window expires after replayMs", async () => {
  const lock = createRefreshLock({ replayMs: 60 })
  let calls = 0
  assert.equal(await lock.run("k8", async () => ++calls), 1)
  assert.equal(await lock.run("k8", async () => ++calls), 1, "within window replayed")
  await sleep(110)
  assert.equal(await lock.run("k8", async () => ++calls), 2, "after expiry re-runs")
  assert.equal(calls, 2)
})

test("sweep removes only expired entries and reports the number removed", async () => {
  const lock = createRefreshLock({ replayMs: 15 })
  await lock.run("a", async () => 1)
  await lock.run("b", async () => 2)
  assert.equal(lock.sweep(), 0)
  assert.equal(lock.size, 2)
  await sleep(30)
  assert.equal(lock.sweep(), 2)
  assert.equal(lock.size, 0)
})

test("different keys are independent", async () => {
  const lock = createRefreshLock()
  const calls = []
  const [a, b] = await Promise.all([
    lock.run("key-a", async () => {
      calls.push("a")
      return "A"
    }),
    lock.run("key-b", async () => {
      calls.push("b")
      return "B"
    }),
  ])
  assert.equal(a, "A")
  assert.equal(b, "B")
  assert.deepEqual(calls.sort(), ["a", "b"])
  assert.equal(lock.size, 2)
})

test("a synchronous throw inside fn is turned into a rejection and does not cache", async () => {
  const lock = createRefreshLock()
  await assert.rejects(
    () =>
      lock.run("sync", () => {
        throw new Error("sync boom")
      }),
    /sync boom/,
  )
  assert.equal(lock.pending, 0)
  assert.equal(lock.size, 0)
  assert.equal(await lock.run("sync", async () => "ok"), "ok")
})
