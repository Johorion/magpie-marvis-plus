// Native asset verification and persistent worker client behavior, with an offline child_process double.

import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerHooks } from "node:module"

const mockChildUrl = new URL("../fixtures/mock-child-process.mjs", import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = String(context.parentURL ?? "").replace(/\\/g, "/")
    if (specifier === "node:child_process" && parent.endsWith("/src/marvis/uskey.mjs")) {
      return { url: mockChildUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const child = await import("../fixtures/mock-child-process.mjs")
const uskey = await import("../../src/marvis/uskey.mjs")
const { verifyNativeAssets, mintAvailable, mintUskey, shutdownUskey, verifyNativeAssets: verify } = uskey

const realAssetsOk = verifyNativeAssets().ok

beforeEach(() => {
  shutdownUskey()
  child.__reset()
})

test("verifyNativeAssets: valid temp manifest succeeds; missing, malformed, traversal and mismatch fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "marvis-uskey-test-"))
  try {
    const native = join(dir, "native")
    mkdirSync(native)
    const workerPath = join(native, "uskey_worker.py")
    writeFileSync(workerPath, "# worker\n")
    const manifestPath = join(dir, "native-manifest.json")
    const dll = join(native, "demo.dll")
    writeFileSync(dll, "not-a-real-dll")
    const hash = createHash("sha256").update("not-a-real-dll").digest("hex").toUpperCase()
    const writeManifest = (files) => writeFileSync(manifestPath, JSON.stringify({ files }), "utf8")

    writeManifest({ "demo.dll": hash })
    assert.deepEqual(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }), { ok: true, error: "" })

    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath: join(dir, "missing.py") }).error, /worker\.py/)
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath: join(dir, "missing.json"), workerPath }).error, /manifest\.json/)
    writeFileSync(manifestPath, "{broken", "utf8")
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /无法解析/)
    writeManifest({})
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /为空/)
    writeManifest({ "../escape.dll": hash })
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /非法文件名/)
    writeManifest({ "demo.dll": "A".repeat(64) })
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /不匹配|缺失/)
    writeManifest({ "missing.dll": hash })
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /缺失/)
    writeManifest({ "demo.dll": "not-a-hash" })
    assert.match(verifyNativeAssets({ nativeDir: native, manifestPath, workerPath }).error, /SHA-256 无效/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("mintAvailable: concurrent cold calls share one ping and one spawn", { skip: !realAssetsOk }, async () => {
  child.__reset({ pingDelayMs: 25 })
  const [first, second] = await Promise.all([mintAvailable(), mintAvailable()])
  assert.equal(first, true)
  assert.equal(second, true)
  assert.equal(child.state.spawnCount, 1)
  assert.equal(child.state.pingCalls, 1)
  assert.equal(uskey.mintGetter, "0xmock")
  assert.equal(await mintAvailable(), true)
  assert.equal(child.state.pingCalls, 1, "successful availability is cached")
})

test("mintAvailable: a failed probe is not cached and the next call retries", { skip: !realAssetsOk }, async () => {
  child.__reset({ pingFailuresRemaining: 1 })
  assert.equal(await mintAvailable(), false)
  assert.match(uskey.mintError, /mock ping failure/)
  assert.equal(await mintAvailable(), true)
  assert.equal(child.state.pingCalls, 2)
  assert.equal(uskey.mintError, "")
})

test("mintUskey sends bus info and returns the worker ticket; failures return empty", { skip: !realAssetsOk }, async () => {
  child.__reset({ ticket: "ticket-xyz" })
  assert.equal(await mintAvailable(), true)
  assert.equal(await mintUskey("bus=a&model=m"), "ticket-xyz")
  assert.deepEqual(child.state.mintCalls, ["bus=a&model=m"])
  child.state.mintOk = false
  assert.equal(await mintUskey("bus=b"), "")
  assert.match(uskey.mintError, /mock mint failure/)
})

test("shutdownUskey kills the worker and resets availability for a fresh spawn", { skip: !realAssetsOk }, async () => {
  assert.equal(await mintAvailable(), true)
  assert.equal(child.state.spawnCount, 1)
  shutdownUskey()
  assert.equal(uskey.mintGetter, "")
  child.__reset()
  assert.equal(await mintAvailable(), true)
  assert.equal(child.state.spawnCount, 1, "state reset before fresh spawn")
})

test("real repository assets pass verification", () => {
  assert.deepEqual(verify(), { ok: true, error: "" })
})
