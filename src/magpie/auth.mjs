// auth object assembly: bundles every auth hook and its display metadata.

import { PROVIDER, ICON, REFRESH_LEAD_MS, PLUGIN_OPTIONS } from "../marvis/catalog.mjs"
import { methods } from "./methods.mjs"
import { refreshHook } from "../marvis/refresh.mjs"
import { loaderHook } from "./loader.mjs"
import { usageHook } from "./usage.mjs"

export function authHooks(input, options = {}) {
  return {
    provider: PROVIDER,
    icon: ICON,
    // Two requests per account, at most two accounts active at once: the provider stays at most
    // four requests in flight, and the spare account joins when one rests.
    maxConcurrency: 2,
    maxAccounts: 2,
    refreshLead: REFRESH_LEAD_MS,
    methods: methods(),
    options: PLUGIN_OPTIONS,
    refresh: refreshHook(),
    loader: loaderHook(input, options),
    usage: usageHook(),
  }
}
