// Local syntax gate matching CI: parse-check every project .mjs file without executing it.
import { execFileSync } from "node:child_process"
import { readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..")
const targets = []
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "native") continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walk(full)
    else if (entry.endsWith(".mjs")) targets.push(full)
  }
}
for (const top of ["index.mjs", "src", "scripts", "tests"]) {
  const full = join(root, top)
  try {
    const st = statSync(full)
    if (st.isDirectory()) walk(full)
    else targets.push(full)
  } catch {
    // index.mjs may not exist during early scaffolding; caller reports final count.
  }
}
let failed = 0
for (const file of targets) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" })
  } catch (err) {
    failed += 1
    console.error(`SYNTAX_FAIL ${relative(root, file)}: ${String(err?.stderr ?? err?.message ?? err).trim()}`)
  }
}
if (failed > 0) process.exit(1)
console.log(`SYNTAX_OK ${targets.length} files`)
