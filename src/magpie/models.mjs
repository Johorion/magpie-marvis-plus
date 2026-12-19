// provider.models hook: static catalog in OpenCode Model shape (no network, no login needed).

import { providerModels } from "../marvis/catalog.mjs"

export function modelsHook() {
  return async (_getAuth) => providerModels()
}
