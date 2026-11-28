#!/usr/bin/env node
// Verifies catalogue/media/: public-domain free-exercise-db frames + manifest.json + NOTICE.md,
// plus optional operator-mounted still/ (WebP) and clip/ (MP4) packs.
//
//   node scripts/catalogue/check-media.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_PACK_PX = 180
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MEDIA = path.join(ROOT, 'catalogue/media')

export function webpSize(b) {
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = b.toString('ascii', 12, 16)
  if (chunk === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff }
  if (chunk === 'VP8L') { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 } }
  if (chunk === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) }
  return null
}

export function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null
  let i = 2
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) break
    const marker = b[i + 1]
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    if (i + 4 > b.length) break
    const len = b.readUInt16BE(i + 2)
    if (len < 2 || i + 2 + len > b.length) break
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (len >= 7) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) }
      return null
    }
    i += 2 + len
  }
  return null
}

// Largest track header (tkhd) in the file: width and height are 16.16 fixed point at its end.
export function mp4Size(b) {
  let best = null
  for (let i = b.indexOf('tkhd'); i > 0; i = b.indexOf('tkhd', i + 4)) {
    const version = b[i + 4]
    const end = i + 4 + (version === 1 ? 96 : 84)
    if (end > b.length) break
    const w = b.readUInt32BE(end - 8) / 65536, h = b.readUInt32BE(end - 4) / 65536
    if (w && h && (!best || w * h > best.w * best.h)) best = { w, h }
  }
  return best
}

const problems = []
let n = 0

if (!fs.existsSync(MEDIA)) {
  problems.push('catalogue/media directory is missing')
}

const allowedTopLevel = new Set(['frames', 'manifest.json', 'NOTICE.md', 'still', 'clip'])
for (const f of fs.existsSync(MEDIA) ? fs.readdirSync(MEDIA) : []) {
  if (!allowedTopLevel.has(f)) problems.push(`catalogue/media/${f}: unexpected entry`)
}

const noticePath = path.join(MEDIA, 'NOTICE.md')
if (!fs.existsSync(noticePath)) {
  problems.push('catalogue/media/NOTICE.md is missing')
} else {
  const noticeText = fs.readFileSync(noticePath, 'utf8')
  if (/licensed to openGym by Gym visual|© Aliaksandr Makatserchyk/i.test(noticeText)) {
    problems.push('catalogue/media/NOTICE.md still claims GymVisual assets are bundled')
  }
}

const manifestPath = path.join(MEDIA, 'manifest.json')
const framesRoot = path.resolve(MEDIA, 'frames')
if (!fs.existsSync(manifestPath)) {
  problems.push('catalogue/media/manifest.json is missing')
} else {
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    problems.push(`catalogue/media/manifest.json: invalid JSON (${err.message})`)
  }
  if (manifest && (typeof manifest.exercises !== 'object' || Array.isArray(manifest.exercises))) {
    problems.push('catalogue/media/manifest.json: missing exercises map')
  } else if (manifest) {
    for (const [id, files] of Object.entries(manifest.exercises)) {
      if (!/^\d{4,5}$/.test(id)) {
        problems.push(`catalogue/media/manifest.json: invalid exercise id "${id}"`)
        continue
      }
      if (!Array.isArray(files) || files.length === 0) {
        problems.push(`catalogue/media/manifest.json: exercise "${id}" has no frames`)
        continue
      }
      for (const rel of files) {
        if (typeof rel !== 'string' || !new RegExp(`^frames/${id}/\\d+\\.(jpg|webp)$`).test(rel)) {
          problems.push(`catalogue/media/manifest.json: invalid frame path "${rel}"`)
          continue
        }
        const resolved = path.resolve(MEDIA, rel)
        if (!resolved.startsWith(framesRoot + path.sep) || !fs.existsSync(resolved)) {
          problems.push(`catalogue/media/${rel}: missing frame file`)
          continue
        }
        const buf = fs.readFileSync(resolved)
        const s = rel.endsWith('.webp') ? webpSize(buf) : jpegSize(buf)
        n++
        if (!s || !s.w || !s.h) problems.push(`catalogue/media/${rel}: invalid image header`)
      }
    }
  }
}

for (const [dir, ext, size] of [['still', '.webp', webpSize], ['clip', '.mp4', mp4Size]]) {
  const d = path.join(MEDIA, dir)
  if (!fs.existsSync(d)) continue
  for (const f of fs.readdirSync(d)) {
    const rel = `catalogue/media/${dir}/${f}`
    if (!new RegExp(`^\\d{4,5}\\${ext}$`).test(f)) { problems.push(`${rel}: expected <id>${ext}`); continue }
    const s = size(fs.readFileSync(path.join(d, f)))
    n++
    if (!s) problems.push(`${rel}: could not read the size, not a ${ext} file?`)
    else if (s.w > MAX_PACK_PX || s.h > MAX_PACK_PX) problems.push(`${rel}: ${s.w}x${s.h}, exceeds ${MAX_PACK_PX}x${MAX_PACK_PX}`)
  }
}

if (problems.length) {
  console.error(problems.slice(0, 40).join('\n') + (problems.length > 40 ? `\n...and ${problems.length - 40} more` : ''))
  process.exit(1)
}
console.log(`media OK: ${n} files verified`)
