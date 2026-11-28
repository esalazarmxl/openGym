// Embedded PWA detection and parent-platform return link helpers.
/* global __EMBEDDED_PWA__, __PARENT_URL__, __PARENT_LABEL__ */

const safeFlag = () => {
  try { return typeof __EMBEDDED_PWA__ !== 'undefined' && __EMBEDDED_PWA__ === true }
  catch { return false }
}

const rawParentUrl = () => {
  try { return typeof __PARENT_URL__ === 'string' ? __PARENT_URL__ : '/' }
  catch { return '/' }
}

const rawParentLabel = () => {
  try { return typeof __PARENT_LABEL__ === 'string' ? __PARENT_LABEL__ : '' }
  catch { return '' }
}

export function isEmbeddedMode(config) {
  if (safeFlag()) return true
  if (config?.features?.embeddedPwa === true || config?.features?.embedded_pwa === true) return true
  return config?.embeddedPwa === true
}

export function parentReturnUrl() {
  const s = rawParentUrl().trim()
  if (!s) return '/'
  if (s.startsWith('/') && !s.startsWith('//')) return s
  try {
    const u = new URL(s)
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString()
  } catch { /* fall through */ }
  return '/'
}

export function parentReturnLabel() {
  return rawParentLabel().trim()
}

export function stripManifestLink(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.querySelectorAll) return
  for (const el of doc.querySelectorAll('link[rel="manifest"]')) el.remove()
}
