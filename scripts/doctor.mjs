// One-command offline health check: runtime, native assets, signing worker, accounts and catalog.
// Reads only safe metadata and never sends network requests.

import { readFileSync } from "node:fs"
import { defaultAuthPath, scanAccounts } from "./lib/account-health.mjs"
import { verifyNativeAssets, mintAvailable, mintHint, shutdownUskey } from "../src/marvis/uskey.mjs"
import { MODELS, PROVIDER, PROVIDER_NAME } from "../src/marvis/catalog.mjs"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const issues = []

const nodeMajor = Number(process.versions.node.split(".")[0])
if (nodeMajor < 22) issues.push(`Node ${process.versions.node} 低于要求（>=22.19）`)

const assets = verifyNativeAssets()
if (!assets.ok) issues.push(`native assets: ${assets.error}`)

let signing = { available: false, hint: "" }
if (assets.ok) {
  try {
    signing.available = await mintAvailable()
    signing.hint = mintHint()
    if (!signing.available) issues.push(`uskey signing: ${signing.hint}`)
  } catch (err) {
    signing.hint = String(err?.message ?? err)
    issues.push(`uskey signing threw: ${signing.hint}`)
  } finally {
    shutdownUskey()
  }
}

const accounts = scanAccounts(defaultAuthPath())
if (!accounts.ok) for (const issue of accounts.issues ?? [accounts.error].filter(Boolean)) issues.push(`accounts: ${issue}`)

const result = {
  ok: issues.length === 0,
  package: { name: pkg.name, version: pkg.version },
  runtime: { node: process.versions.node, platform: process.platform },
  provider: { id: PROVIDER, name: PROVIDER_NAME, models: MODELS.map((m) => m.id) },
  nativeAssets: assets,
  signing,
  accounts,
  issues,
}
console.log(JSON.stringify(result, null, 2))
process.exit(result.ok ? 0 : 1)
