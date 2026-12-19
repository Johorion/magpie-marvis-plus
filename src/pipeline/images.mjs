// Normalize image parts to OpenAI image_url + base64 data URI before sending to Marvis.
// Supports http(s) URLs (downloaded without Marvis auth headers), bare base64, and Anthropic image parts.
// Invalid or unreachable images throw InvalidImageError instead of silently dropping the image.

import { lookup as defaultLookup } from "node:dns/promises"
import { isIP } from "node:net"

export class InvalidImageError extends Error {
  constructor(message) {
    super(message)
    this.name = "InvalidImageError"
  }
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 20_000
const SUPPORTED_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

function fail(message) {
  throw new InvalidImageError(message)
}

function sniffMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif"
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp"
  }
  return ""
}

function normalizedMime(bytes, declared = "") {
  const sniffed = sniffMime(bytes)
  if (sniffed) return sniffed
  const clean = String(declared).split(";", 1)[0].trim().toLowerCase()
  if (clean === "image/jpg") return "image/jpeg"
  if (SUPPORTED_MIME.has(clean)) return clean
  return ""
}

function decodeBase64(input) {
  const compact = String(input ?? "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/")
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    fail("裸 base64 图片格式无效；请改用完整的 data:image/...;base64,...。")
  }
  if (compact.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) fail("图片超过 20 MiB 上限，未发往 Marvis。")
  const unpadded = compact.replace(/=+$/, "")
  if (unpadded.length % 4 === 1) fail("裸 base64 图片长度无效；请改用完整的 data URI。")
  const padded = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4)
  const bytes = Buffer.from(padded, "base64")
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) fail("图片为空或超过 20 MiB 上限，未发往 Marvis。")
  return bytes
}

function base64DataUri(data, declaredMime = "") {
  const bytes = decodeBase64(data)
  const mime = normalizedMime(bytes, declaredMime)
  if (!mime) fail("无法识别图片类型（仅支持 PNG / JPEG / GIF / WebP）；请改用带正确 media type 的 data URI。")
  return `data:${mime};base64,${bytes.toString("base64")}`
}

async function readLimited(response) {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    total += chunk.length
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {})
      fail("远程图片超过 20 MiB 上限，未发往 Marvis。")
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function parseIpv6ToBigInt(raw) {
  let s = String(raw).toLowerCase().split("%")[0]
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1)
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":")
    if (lastColon < 0) return null
    const parts = s.slice(lastColon + 1).split(".").map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    s = `${s.slice(0, lastColon + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`
  }
  const halves = s.split("::")
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (halves.length === 1) {
    if (left.length !== 8) return null
  } else if (left.length + right.length >= 8) {
    return null
  }
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0
  const groups = [...left, ...Array(fill).fill("0"), ...right]
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    value = (value << 16n) | BigInt(parseInt(group, 16))
  }
  return value
}

const BLOCKED_IPV6_PREFIXES = [
  ["64:ff9b::", 96], // NAT64 well-known prefix
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
].map(([prefix, bits]) => {
  const mask = ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits)
  return { mask, value: parseIpv6ToBigInt(prefix) & mask }
})

function isPrivateIpv6(ip) {
  const value = parseIpv6ToBigInt(ip)
  if (value === null) return true
  const top96 = value >> 32n
  if (top96 === 0n) return true // ::/96: unspecified, loopback and IPv4-compatible addresses
  if (top96 === 0xffffn) {
    const v4 = Number(value & 0xffffffffn)
    return isPrivateIp(`${(v4 >>> 24) & 255}.${(v4 >>> 16) & 255}.${(v4 >>> 8) & 255}.${v4 & 255}`)
  }
  return BLOCKED_IPV6_PREFIXES.some((prefix) => (value & prefix.mask) === prefix.value)
}

function isPrivateIp(ip) {
  if (ip.includes(":")) return isPrivateIpv6(ip)
  const parts = ip.split(".").map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0) return true
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true
  if (a === 203 && b === 0) return true
  if (a >= 224) return true
  return false
}

async function assertPublicHttpUrl(parsed, lookupImpl) {
  if (parsed.username || parsed.password) fail("图片 URL 不允许携带账号信息，未发往 Marvis。")
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  if (isIP(host)) {
    if (isPrivateIp(host)) fail("图片地址指向本机 / 内网 / 保留地址，已拦截，未发往 Marvis。")
    return
  }
  let records
  try {
    records = await lookupImpl(host, { all: true, verbatim: true })
  } catch {
    fail("图片域名无法解析，未发往 Marvis。")
  }
  const resolved = records || []
  if (!resolved.length) fail("图片域名没有可用解析结果，未发往 Marvis。")
  const publicRecords = resolved.filter((record) => !isPrivateIp(record.address))
  if (!publicRecords.length) fail("图片地址指向本机 / 内网 / 保留地址，已拦截，未发往 Marvis。")
  // Allow mixed public + DNS sinkhole answers (0.0.0.0 / ::) because filtering DNS returns those
  // alongside valid CDN records, but reject other private answers so rebinding attempts are not trusted.
  const routablePrivate = resolved.some((record) => {
    if (!isPrivateIp(record.address)) return false
    const address = String(record.address).toLowerCase()
    return address !== "0.0.0.0" && address !== "::"
  })
  if (routablePrivate) fail("图片域名解析到本机 / 内网 / 保留地址，已拦截，未发往 Marvis。")
  // Residual risk: fetch performs its own DNS lookup, so strict rebinding prevention would need
  // connect-time address pinning.
}

function normalizeDataUri(url) {
  const comma = url.indexOf(",")
  if (comma < 0) fail("data URI 缺少数据段，未发往 Marvis。")
  const header = url.slice(5, comma)
  if (!/;base64/i.test(header)) fail("只支持 base64 形态的 data:image URI，未发往 Marvis。")
  return base64DataUri(url.slice(comma + 1), header.split(";")[0])
}

async function downloadDataUri(url, fetchImpl, lookupImpl = defaultLookup) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    fail("图片 URL 无效，未发往 Marvis。")
  }
  if (!["http:", "https:"].includes(parsed.protocol)) fail("图片 URL 只支持 http / https，未发往 Marvis。")
  await assertPublicHttpUrl(parsed, lookupImpl)

  let response
  try {
    response = await fetchImpl(parsed.href, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "error" })
  } catch {
    fail("远程图片下载失败、超时或发生重定向，未发往 Marvis。")
  }
  if (!response.ok) fail(`远程图片下载失败（HTTP ${response.status}），未发往 Marvis。`)
  const declaredLength = Number(response.headers.get("content-length") ?? 0)
  if (declaredLength > MAX_IMAGE_BYTES) fail("远程图片超过 20 MiB 上限，未发往 Marvis。")
  let bytes
  try {
    bytes = await readLimited(response)
  } catch (err) {
    if (err instanceof InvalidImageError) throw err
    fail("读取远程图片失败，未发往 Marvis。")
  }
  if (!bytes.length) fail("远程图片内容为空，未发往 Marvis。")
  const mime = normalizedMime(bytes, response.headers.get("content-type") ?? "")
  if (!mime) fail("远程地址返回的不是受支持的 PNG / JPEG / GIF / WebP 图片，未发往 Marvis。")
  return `data:${mime};base64,${bytes.toString("base64")}`
}

async function normalizeUrl(value, fetchImpl, lookupImpl) {
  const url = String(value ?? "").trim()
  if (!url) fail("图片地址为空，未发往 Marvis。")
  if (/^data:image\//i.test(url)) return normalizeDataUri(url)
  if (/^https?:\/\//i.test(url)) return downloadDataUri(url, fetchImpl, lookupImpl)
  return base64DataUri(url)
}

async function normalizePart(part, fetchImpl, lookupImpl) {
  if (!part || typeof part !== "object" || Array.isArray(part)) return part
  if (part.type === "image_url") {
    const current = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
    const url = await normalizeUrl(current, fetchImpl, lookupImpl)
    if (url === current) return part
    const imageUrl = typeof part.image_url === "object" && part.image_url !== null ? part.image_url : {}
    return { ...part, image_url: { ...imageUrl, url } }
  }
  if (part.type === "image") {
    const source = part.source
    if (source?.type === "base64" && source.data) {
      return { type: "image_url", image_url: { url: base64DataUri(source.data, source.media_type) } }
    }
    if (source?.type === "url" && source.url) {
      return { type: "image_url", image_url: { url: await downloadDataUri(source.url, fetchImpl, lookupImpl) } }
    }
    fail("Anthropic image part 缺少可转换的 base64 / url source；为避免静默丢图，这次请求已拦截。")
  }
  return part
}

export async function normalizeMessages(messages, fetchImpl = globalThis.fetch, lookupImpl = defaultLookup) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const out = []
  for (const message of messages) {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) {
      out.push(message)
      continue
    }
    let messageChanged = false
    const content = []
    for (const part of message.content) {
      const next = await normalizePart(part, fetchImpl, lookupImpl)
      if (next !== part) messageChanged = true
      content.push(next)
    }
    if (messageChanged) {
      out.push({ ...message, content })
      changed = true
    } else {
      out.push(message)
    }
  }
  return changed ? out : messages
}
