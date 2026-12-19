// Read-only multi-account health check for the local magpie auth store.
// Prints only safe metadata (no access/refresh tokens, openids or guids).

import { scanAccounts } from "./lib/account-health.mjs"

const result = scanAccounts()
console.log(JSON.stringify(result, null, 2))
process.exit(result.ok ? 0 : 1)
