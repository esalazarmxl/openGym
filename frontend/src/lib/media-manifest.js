// Lazily loads exercise-media/manifest.json so openGym supports both 2-frame photo packs
// (free-exercise-db) and legacy video/WebP clip packs seamlessly without changing unit tests.
import { useEffect, useState } from 'react'

const FALLBACK = { mode: 'clip', exercises: {} }
let cached = null
let inflight = null

function normalizeManifest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return FALLBACK
  return {
    v: Number(data.v) || 1,
    provider: typeof data.provider === 'string' ? data.provider : null,
    license: typeof data.license === 'string' ? data.license : null,
    mode: data.mode === 'frames' ? 'frames' : 'clip',
    exercises: data.exercises && typeof data.exercises === 'object' && !Array.isArray(data.exercises) ? data.exercises : {},
  }
}

export function loadMediaManifest() {
  if (cached) return Promise.resolve(cached)
  if (inflight) return inflight
  if (typeof fetch !== 'function') {
    cached = FALLBACK
    return Promise.resolve(cached)
  }
  inflight = fetch('exercise-media/manifest.json', { credentials: 'same-origin' })
    .then(r => (r && r.ok ? r.json() : FALLBACK))
    .then(normalizeManifest)
    .catch(() => FALLBACK)
    .then(m => {
      cached = m
      return m
    })
  return inflight
}

export function useMediaManifest() {
  const [manifest, setManifest] = useState(() => cached || (typeof fetch !== 'function' ? FALLBACK : null))
  useEffect(() => {
    if (cached) {
      setManifest(cached)
      return
    }
    let alive = true
    loadMediaManifest().then(m => {
      if (alive) setManifest(m)
    })
    return () => { alive = false }
  }, [])
  return manifest
}

export function getExerciseFrames(manifest, ex) {
  const id = ex && typeof ex === 'object' ? ex.id : ex
  if (id == null) return []
  const variantOf = ex && typeof ex === 'object' ? ex.variantOf : null
  const list = manifest?.exercises?.[String(id)]
    ?? (variantOf != null ? manifest?.exercises?.[String(variantOf)] : null)
  if (!Array.isArray(list) || !list.length) return []
  return list
    .filter(p => typeof p === 'string' && p.trim())
    .map(p => (p.startsWith('/') || p.startsWith('exercise-media/') || /^https?:\/\//.test(p) ? p : 'exercise-media/' + p))
}

export function _resetMediaManifestForTest(next = null) {
  cached = next ? normalizeManifest(next) : null
  inflight = null
}
