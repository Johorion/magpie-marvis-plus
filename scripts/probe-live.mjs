// Low-volume live smoke probe through the local magpie shim (default 3426 -> 3425).
// Sends ONE tiny non-stream request; never reads credentials and never calls upstream directly.
// Usage: node scripts/probe-live.mjs [model] [stream]

const url = process.env.MARVIS_PROBE_URL || "http://127.0.0.1:3426/v1/chat/completions"
const model = process.argv[2] || "marvis/deepseek-v4.1-flash-1214"
const stream = process.argv[3] === "stream"
const out = {
  requested: model,
  stream,
  status: 0,
  bodyModel: null,
  modelHeaders: {},
  finish: null,
  content: null,
  error: null,
}
try {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 1, stream, messages: [{ role: "user", content: "hi" }] }),
    signal: AbortSignal.timeout(90_000),
  })
  out.status = res.status
  for (const [k, v] of res.headers.entries()) {
    if (/model|fingerprint|served/i.test(k)) out.modelHeaders[k] = String(v).slice(0, 160)
  }
  const text = await res.text()
  if (stream) {
    const firstData = text.split(/\r?\n/).find((line) => line.startsWith("data:") && !line.includes("[DONE]"))
    try {
      const payload = JSON.parse((firstData ?? "").replace(/^data:\s*/, ""))
      out.bodyModel = payload.model ?? null
      out.finish = payload.choices?.[0]?.finish_reason ?? null
      out.content = String(payload.choices?.[0]?.delta?.content ?? "").slice(0, 120)
    } catch {
      out.content = text.slice(0, 120)
    }
  } else {
    try {
      const json = JSON.parse(text)
      out.bodyModel = json.model ?? null
      out.finish = json.choices?.[0]?.finish_reason ?? null
      out.content = String(json.choices?.[0]?.message?.content ?? json.error?.message ?? "").slice(0, 120)
    } catch {
      out.content = text.slice(0, 120)
    }
  }
} catch (err) {
  out.error = `${err?.name ?? ""} ${String(err?.message ?? err).slice(0, 160)}`.trim()
}
console.log(JSON.stringify(out))
process.exit(out.status === 200 ? 0 : 1)
