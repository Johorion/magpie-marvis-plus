// Test double for node:child_process used only when src/marvis/uskey.mjs spawns its worker.

import { EventEmitter } from "node:events"

export const state = {
  pingDelayMs: 0,
  mintDelayMs: 0,
  pingFailuresRemaining: 0,
  pingOk: true,
  mintOk: true,
  ticket: "mock-ticket",
  spawnCount: 0,
  pingCalls: 0,
  mintCalls: [],
  lastSpawn: null,
  children: [],
}

export function __reset(over = {}) {
  Object.assign(state, {
    pingDelayMs: 0,
    mintDelayMs: 0,
    pingFailuresRemaining: 0,
    pingOk: true,
    mintOk: true,
    ticket: "mock-ticket",
    spawnCount: 0,
    pingCalls: 0,
    mintCalls: [],
    lastSpawn: null,
    children: [],
  })
  Object.assign(state, over)
}

export function spawn(command, args, options) {
  state.spawnCount += 1
  state.lastSpawn = { command, args, options }
  const proc = new EventEmitter()
  proc.exitCode = null
  proc.stdout = new EventEmitter()
  proc.stdout.setEncoding = () => {}
  const emit = (message) => {
    if (proc.exitCode !== null) return
    proc.stdout.emit("data", JSON.stringify(message) + "\n")
  }
  proc.stdin = {
    on() {},
    write(line) {
      let req
      try {
        req = JSON.parse(line)
      } catch {
        return
      }
      if (req.ping) {
        state.pingCalls += 1
        setTimeout(() => {
          if (state.pingFailuresRemaining > 0) {
            state.pingFailuresRemaining -= 1
            emit({ id: req.id, ok: false, err: "mock ping failure" })
            return
          }
          emit(
            state.pingOk
              ? { id: req.id, ok: true, getter: "0xmock", app_ver: "test" }
              : { id: req.id, ok: false, err: "mock unavailable" },
          )
        }, state.pingDelayMs)
        return
      }
      state.mintCalls.push(String(req.bus ?? ""))
      setTimeout(() => {
        emit(
          state.mintOk
            ? { id: req.id, ok: true, ticket: state.ticket }
            : { id: req.id, ok: false, err: "mock mint failure" },
        )
      }, state.mintDelayMs)
    },
  }
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0
      proc.emit("exit", 0, null)
    }
    return true
  }
  state.children.push(proc)
  return proc
}
