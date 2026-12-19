// Account display name selection.
//
// Priority: phone (masked) -> email -> user id -> empty string. Internal identifiers
// (iam::..., urn:..., uuid, bare hashes) are never shown as display names.

/** Mask a phone number as 138****8000; accepts +86 / 0086 prefixes and pre-masked input. */
export function maskPhone(raw) {
  const text = String(raw ?? "").trim()
  const compact = text.replace(/\s+/g, "")
  const stripped = compact.replace(/^(?:\+?86|0086)/, "")
  if (/^\d{3}\*{4}\d{4}$/.test(stripped)) return stripped

  let digits = text.replace(/\D/g, "")
  if (digits.startsWith("0086")) {
    if (digits.length !== 15) return ""
    digits = digits.slice(4)
  } else if (digits.startsWith("86") && digits.length === 13) {
    digits = digits.slice(2)
  }
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

const IDENTIFIER_PATTERNS = [
  /::/,
  /^urn:/i,
  /^hw[0-9a-z]{8,}$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-/i,
  /^[0-9a-f]{16,}$/i,
]

/** Whether a value looks like an internal identifier rather than a display name. */
export function looksLikeIdentifier(v) {
  const s = String(v ?? "").trim()
  if (!s) return false
  return IDENTIFIER_PATTERNS.some((re) => re.test(s))
}

/** Pick a human-readable name from an account info object. */
export function accountLabelOf(info, o = {}) {
  if (!info || typeof info !== "object") return ""
  const mobileKeys = o.mobile ?? ["maskedMobile", "mobile", "phone", "phoneNumber"]
  const emailKeys = o.email ?? ["email", "desensitizedEmail", "mail"]
  const idKeys = o.id ?? ["userId", "username", "name", "accountId"]
  const strip = o.strip ?? /^\+?86\s*/
  const mask = o.mask ?? true
  const allowId = o.allowId ?? false

  for (const k of mobileKeys) {
    const v = String(info[k] ?? "").trim()
    if (!v) continue
    if (mask) {
      const masked = maskPhone(v)
      if (masked) return masked
      continue
    }
    return v.replace(strip, "")
  }
  for (const k of emailKeys) {
    const v = String(info[k] ?? "").trim()
    if (v) return v
  }
  for (const k of idKeys) {
    const v = String(info[k] ?? "").trim()
    if (v && (allowId || !looksLikeIdentifier(v))) return v
  }
  return ""
}

/** Call fetchUserInfo, swallowing failures and returning an empty label. */
export async function resolveAccountLabel(fetchUserInfo, credential, log = () => {}, o = {}) {
  try {
    const info = await fetchUserInfo(credential)
    return accountLabelOf(info, o)
  } catch (e) {
    log(`拿不到账号信息，卡片将显示供应商名：${e?.message ?? e}`)
    return ""
  }
}

/** Build host-facing { accountId, uid } where accountId is a display name and uid the identity. */
export function resolveAccount({ phone, name, urn } = {}) {
  const phoneLabel = maskPhone(phone)
  const rawName = String(name ?? "").trim()
  const nameLabel = rawName && !looksLikeIdentifier(rawName) ? rawName : ""
  const accountId = phoneLabel || nameLabel
  const uid = String(urn ?? "").trim()
  return { ...(accountId ? { accountId } : {}), ...(uid ? { uid } : {}) }
}
