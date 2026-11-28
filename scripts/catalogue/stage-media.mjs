#!/usr/bin/env node
// Copies bundled exercise media (free-exercise-db frames/ + manifest.json, and/or optional
// still/ + clip/ packs) next to a built app under exercise-media/.
//
//   node scripts/catalogue/stage-media.mjs frontend/dist
//   APP_MEDIA_DIR=/private/app node scripts/catalogue/stage-media.mjs frontend/dist
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.resolve(process.argv[2] || 'frontend/dist')
const media = path.join(ROOT, 'catalogue/media')
const appDir = process.env.APP_MEDIA_DIR
const clipExt = process.env.VITE_CLIP_EXT === 'webp' ? '.webp' : '.mp4'
if (clipExt === '.webp' && !appDir) {
  console.error('VITE_CLIP_EXT=webp needs APP_MEDIA_DIR')
  process.exit(1)
}

const clipFrom = appDir || path.join(media, 'clip')
if (appDir && (!fs.existsSync(clipFrom) || !fs.readdirSync(clipFrom).some(f => f.endsWith(clipExt)))) {
  console.error(`no ${clipExt} animations in ${clipFrom}${clipExt === '.mp4' ? ': a release folder holds WebP, set VITE_CLIP_EXT=webp' : ''}`)
  process.exit(1)
}

const copyDir = (from, to, ext) => {
  if (!fs.existsSync(from)) return 0
  fs.mkdirSync(to, { recursive: true })
  let n = 0
  for (const f of fs.readdirSync(from)) {
    if (!f.endsWith(ext)) continue
    fs.copyFileSync(path.join(from, f), path.join(to, f))
    n++
  }
  return n
}

const dest = path.join(out, 'exercise-media')
fs.mkdirSync(dest, { recursive: true })

let framesCopied = 0
const framesDir = path.join(media, 'frames')
if (fs.existsSync(framesDir)) {
  const destFrames = path.join(dest, 'frames')
  fs.mkdirSync(destFrames, { recursive: true })
  for (const id of fs.readdirSync(framesDir)) {
    const srcEx = path.join(framesDir, id)
    if (!fs.statSync(srcEx).isDirectory()) continue
    framesCopied += copyDir(srcEx, path.join(destFrames, id), '.jpg')
  }
}
const manifestFile = path.join(media, 'manifest.json')
if (fs.existsSync(manifestFile)) {
  fs.copyFileSync(manifestFile, path.join(dest, 'manifest.json'))
}

const stills = copyDir(path.join(media, 'still'), path.join(dest, 'still'), '.webp')
const clips = fs.existsSync(clipFrom) ? copyDir(clipFrom, path.join(dest, 'clip'), clipExt) : 0

if (framesCopied === 0 && stills === 0 && clips === 0) {
  console.error('No exercise media found to stage in catalogue/media/')
  process.exit(1)
}

if (fs.existsSync(path.join(media, 'NOTICE.md'))) {
  fs.copyFileSync(path.join(media, 'NOTICE.md'), path.join(dest, 'NOTICE.md'))
}
console.log(`media: ${framesCopied} frames, ${stills} stills, ${clips} animations -> ${path.relative(ROOT, out) || out}`)
