// Test double for src/marvis/uskey.mjs, installed via node:module registerHooks.
// Keeps all ticket minting offline; no Python worker or native DLLs are touched.
export let mintError = ""
export let mintGetter = "0xtest"

const state = {
  available: true,
  ticket: "test-ticket",
  uniqueTickets: true,
  errorOnAvailable: "",
  errorOnMint: "",
  mintFail: false,
  throwAvailable: false,
  seq: 0,
  pingCalls: 0,
  mintCalls: [],
}

export function __reset(over = {}) {
  state.available = true
  state.ticket = "test-ticket"
  state.uniqueTickets = true
  state.errorOnAvailable = ""
  state.errorOnMint = ""
  state.mintFail = false
  state.throwAvailable = false
  state.seq = 0
  state.pingCalls = 0
  state.mintCalls = []
  mintError = ""
  mintGetter = "0xtest"
  Object.assign(state, over)
}

export function __state() {
  return state
}

export async function mintAvailable() {
  state.pingCalls += 1
  if (state.throwAvailable) throw new Error("mock ping explosion")
  if (!state.available) {
    mintError = state.errorOnAvailable || "mock assets missing"
    return false
  }
  mintError = ""
  return true
}

export async function mintUskey(bus) {
  state.mintCalls.push(bus)
  if (state.mintFail) {
    mintError = state.errorOnMint || "mock mint failed"
    return ""
  }
  state.seq += 1
  return state.uniqueTickets ? `${state.ticket}-${state.seq}` : state.ticket
}

export function mintHint() {
  return mintGetter ? `mock getter ${mintGetter}` : `mock unavailable: ${mintError}`
}

export function shutdownUskey() {}

export const resetUskey = shutdownUskey
