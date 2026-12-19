// magpie provider plugin entrypoint for Tencent Marvis.
// Exports exactly one plugin factory and one plain _internal object for tests.

import { configHook } from "./src/magpie/config.mjs"
import { authHooks } from "./src/magpie/auth.mjs"
import { modelsHook } from "./src/magpie/models.mjs"
import {
  PROVIDER,
  PROVIDER_NAME,
  BASE_V1,
  staticModels,
  providerModels,
  DEFAULT_MODEL,
} from "./src/marvis/catalog.mjs"

export async function MarvisAuthPlugin(input, options) {
  return {
    config: configHook(),
    auth: authHooks(input, options),
    provider: {
      id: PROVIDER,
      models: modelsHook(),
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE_V1,
  staticModels,
  providerModels,
  DEFAULT_MODEL,
}
