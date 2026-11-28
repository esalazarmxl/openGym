// White-label tenant branding, persisted tenant context for offline checks, and membership status helpers.
export const TENANT_CTX_KEY = 'og_tenant_ctx_v1'

const HEX_RE = /^#[0-9a-fA-F]{6}$/

function parseHex(hex) {
  const clean = hex.slice(1)
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function luminance(rgb) {
  const c = rgb.map(v => {
    const n = v / 255
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

function contrastRatio(a, b) {
  const l1 = luminance(a)
  const l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function contrastInkFor(hex) {
  const rgb = parseHex(hex)
  const darkInk = [15, 23, 42] // #0f172a
  const lightInk = [255, 255, 255]
  return contrastRatio(rgb, darkInk) >= contrastRatio(rgb, lightInk) ? '#0f172a' : '#ffffff'
}

function sanitizeLogoUrl(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s.length > 512) return null
  if (s.startsWith('//')) return null
  if (s.startsWith('/') || s.startsWith('./')) return s
  try {
    const u = new URL(s)
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString()
  } catch {
    return null
  }
  return null
}

function cleanText(raw, maxLen = 80) {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
  return s || null
}

export function sanitizeBranding(branding) {
  if (!branding || typeof branding !== 'object' || Array.isArray(branding)) return null
  const displayName = cleanText(branding.displayName ?? branding.name, 80)
  const logoUrl = sanitizeLogoUrl(branding.logoUrl)
  const rawPrimary = typeof branding.primaryColor === 'string' ? branding.primaryColor.trim() : ''
  const rawAccent = typeof branding.accentColor === 'string' ? branding.accentColor.trim() : ''
  const primaryColor = HEX_RE.test(rawPrimary) ? rawPrimary.toLowerCase() : null
  const accentColor = HEX_RE.test(rawAccent) ? rawAccent.toLowerCase() : null
  const primaryContrast = primaryColor ? contrastInkFor(primaryColor) : null
  if (!displayName && !logoUrl && !primaryColor && !accentColor) return null
  return { displayName, logoUrl, primaryColor, primaryContrast, accentColor }
}

const ORG_PROPS = [
  '--org-primary',
  '--org-primary-contrast',
  '--org-accent',
  '--org-acc-override',
]

export function applyTenantBranding(branding, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.documentElement?.style) return null
  const root = doc.documentElement
  const clean = sanitizeBranding(branding)
  if (!clean) {
    for (const p of ORG_PROPS) root.style.removeProperty(p)
    delete root.dataset.tenantBrand
    return null
  }
  if (clean.primaryColor) {
    root.style.setProperty('--org-primary', clean.primaryColor)
    root.style.setProperty('--org-primary-contrast', clean.primaryContrast)
    root.dataset.tenantBrand = '1'
  } else {
    root.style.removeProperty('--org-primary')
    root.style.removeProperty('--org-primary-contrast')
    delete root.dataset.tenantBrand
  }
  if (clean.accentColor) {
    root.style.setProperty('--org-accent', clean.accentColor)
  } else {
    root.style.removeProperty('--org-accent')
  }
  return clean
}

export function saveTenantContext(ctx) {
  if (typeof localStorage === 'undefined') return null
  if (!ctx || typeof ctx !== 'object') {
    clearTenantContext()
    return null
  }
  const normalized = {
    tenantId: cleanText(ctx.tenantId, 128),
    branding: sanitizeBranding(ctx.branding),
    gyms: Array.isArray(ctx.gyms) ? ctx.gyms : [],
    trainingRoles: ctx.trainingRoles && typeof ctx.trainingRoles === 'object' ? ctx.trainingRoles : null,
    membershipStatus: cleanText(ctx.membershipStatus, 32),
    membershipExpiresAt: cleanText(ctx.membershipExpiresAt, 64),
    savedAt: new Date().toISOString(),
  }
  try {
    localStorage.setItem(TENANT_CTX_KEY, JSON.stringify(normalized))
  } catch { /* ignore storage quota errors */ }
  return normalized
}

export function loadTenantContext() {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(TENANT_CTX_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return {
      ...parsed,
      branding: sanitizeBranding(parsed.branding),
    }
  } catch {
    return null
  }
}

export function clearTenantContext(doc = typeof document !== 'undefined' ? document : null) {
  if (typeof localStorage !== 'undefined') {
    try { localStorage.removeItem(TENANT_CTX_KEY) } catch { /* ignore */ }
  }
  applyTenantBranding(null, doc)
}

export function isMembershipBlockedOffline(ctx = loadTenantContext(), now = Date.now()) {
  if (!ctx || typeof ctx !== 'object') return false
  const status = typeof ctx.membershipStatus === 'string' ? ctx.membershipStatus.toLowerCase() : ''
  if (status === 'staff_exempt') return false
  if (status === 'suspended' || status === 'expired' || status === 'inactive') return true
  if (ctx.membershipExpiresAt) {
    const exp = Date.parse(ctx.membershipExpiresAt)
    const nowMs = now instanceof Date ? now.getTime() : Number(now)
    if (Number.isFinite(exp) && Number.isFinite(nowMs) && exp <= nowMs) return true
  }
  return false
}
