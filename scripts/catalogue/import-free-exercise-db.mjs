#!/usr/bin/env node
// Imports public-domain exercise photographs from yuhonas/free-exercise-db (The Unlicense)
// into catalogue/media/frames/<openGymId>/<idx>.jpg and generates manifest.json + NOTICE.md.
//
//   node scripts/catalogue/import-free-exercise-db.mjs
//   FREE_EXERCISE_DB_DIR=/path/to/free-exercise-db node scripts/catalogue/import-free-exercise-db.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const CAT_EX_DIR = path.join(ROOT, 'catalogue/exercises')
const MEDIA_DIR = path.join(ROOT, 'catalogue/media')
const FRAMES_DIR = path.join(MEDIA_DIR, 'frames')
const REPO_URL = 'https://github.com/yuhonas/free-exercise-db.git'
const MAX_IMAGE_BYTES = 1024 * 1024 // 1 MB per frame

const UNLICENSE_TEXT = `This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>`

function normalizeBase(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/dumbell/g, 'dumbbell')
    .replace(/\bpush[\s-]+ups?\b/g, 'pushup')
    .replace(/\bpull[\s-]+ups?\b/g, 'pullup')
    .replace(/\bchin[\s-]+ups?\b/g, 'chinup')
    .replace(/\bsit[\s-]+ups?\b/g, 'situp')
    .replace(/\bstep[\s-]+ups?\b/g, 'stepup')
    .replace(/\bt[\s-]+bar\b/g, 'tbar')
    .replace(/\bez[\s-]+bar(bell)?(\s+curl)?\b/g, (_, _b, curl) => (curl ? 'ez barbell curl' : 'ez barbell'))
    .replace(/[\/\-_]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeSynonyms(name) {
  return normalizeBase(name)
    .replace(/\bsingle arm\b/g, 'one arm')
    .replace(/\bsingle leg\b/g, 'one leg')
    .replace(/\balternating\b/g, 'alternate')
    .replace(/\b(exercise ball|swiss ball|stability ball)\b/g, 'stability ball')
    .replace(/\bfoam roll(er)?\b/g, 'roller')
    .replace(/\b(e z curl bar|ez curl bar|ez bar)\b/g, 'ez barbell')
    .replace(/\bkettlebells\b/g, 'kettlebell')
    .replace(/\bbands\b/g, 'band')
    .replace(/\bdb\b/g, 'dumbbell')
    .replace(/\bbb\b/g, 'barbell')
    .replace(/\bskullcrusher\b/g, 'skull crusher')
    .replace(/\bpulldowns\b/g, 'pulldown')
    .replace(/\bpushdowns\b/g, 'pushdown')
    .replace(/\bab\b/g, 'abdominal')
    .replace(/\bglute\b/g, 'glutes')
    .replace(/\bsmith\b/g, 'smith')
    .replace(/\s+/g, ' ')
    .trim()
}

const STOPWORDS = new Set(['the', 'with', 'on', 'a', 'an', 'to', 'of', 'in', 'from'])
const POS_WORDS = new Set(['standing', 'seated', 'lying', 'bent', 'over'])
const GRIP_MODIFIER_WORDS = new Set([
  'standing', 'seated', 'lying', 'bent', 'over',
  'wide', 'close', 'narrow', 'medium', 'grip',
  'overhand', 'underhand', 'neutral', 'reverse', 'supinated', 'pronated',
  'palms', 'facing', 'up', 'down', 'flat', 'bench',
])

function singularizeWord(w) {
  if (w.length <= 3) return w
  if (w === 'flyes' || w === 'flies') return 'fly'
  if (w.endsWith('sses') || w.endsWith('shes') || w.endsWith('ches') || w.endsWith('xes')) return w.slice(0, -2)
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1)
  return w
}

function normalizeTokensKey(name, { stripPosition = false, stripModifiers = false, useSynonyms = false } = {}) {
  const base = useSynonyms ? normalizeSynonyms(name) : normalizeBase(name)
  const dropWords = stripModifiers ? GRIP_MODIFIER_WORDS : stripPosition ? POS_WORDS : null
  const tokens = base
    .split(' ')
    .filter(Boolean)
    .map(singularizeWord)
    .filter(w => !STOPWORDS.has(w) && (!dropWords || !dropWords.has(w)))
  return [...new Set(tokens)].sort().join(' ')
}

const FEDB_EQ_PREFIX = {
  'body only': '',
  machine: 'lever',
  'e-z curl bar': 'ez barbell',
  'exercise ball': 'stability ball',
  bands: 'band',
  kettlebells: 'kettlebell',
  'foam roll': 'roller',
  barbell: 'barbell',
  dumbbell: 'dumbbell',
  cable: 'cable',
  'medicine ball': 'medicine ball',
  other: '',
}

const FEDB_TO_OG_EQ = {
  'body only': ['body weight', 'assisted'],
  machine: ['leverage machine', 'sled machine', 'smith machine', 'cable', 'assisted'],
  'e-z curl bar': ['ez barbell', 'barbell'],
  'exercise ball': ['stability ball'],
  bands: ['band', 'resistance band'],
  kettlebells: ['kettlebell'],
  'foam roll': ['roller'],
  barbell: ['barbell', 'olympic barbell', 'trap bar'],
  dumbbell: ['dumbbell'],
  cable: ['cable'],
  'medicine ball': ['medicine ball'],
  other: null,
}

function equipmentCompatible(fedbEntry, ogEx) {
  const eq = String(fedbEntry.equipment || '').toLowerCase()
  if (!eq || eq === 'other' || eq === 'null') return true
  const allowed = FEDB_TO_OG_EQ[eq]
  if (!allowed) return true
  return allowed.includes(ogEx.equipment)
}

const FEDB_MUSCLE_TO_BODYPART = {
  abdominals: ['waist', 'full body'],
  abductors: ['upper legs'],
  adductors: ['upper legs'],
  biceps: ['upper arms'],
  calves: ['lower legs'],
  chest: ['chest'],
  forearms: ['lower arms'],
  glutes: ['upper legs'],
  hamstrings: ['upper legs'],
  lats: ['back'],
  'lower back': ['back', 'waist'],
  'middle back': ['back'],
  neck: ['neck'],
  quadriceps: ['upper legs'],
  shoulders: ['shoulders'],
  traps: ['back', 'shoulders'],
  triceps: ['upper arms'],
}

function bodyPartsCompatible(fedbEntry, ogEx) {
  if (ogEx.bodyPart === 'cardio' && fedbEntry.category === 'cardio') return true
  if (ogEx.bodyPart === 'full body') return true
  const primaries = Array.isArray(fedbEntry.primaryMuscles) ? fedbEntry.primaryMuscles : []
  if (!primaries.length) return true
  for (const m of primaries) {
    const allowed = FEDB_MUSCLE_TO_BODYPART[String(m).toLowerCase()]
    if (!allowed || allowed.includes(ogEx.bodyPart)) return true
  }
  return false
}

function isValidJpeg(buf) {
  return buf.length >= 4 && buf.length <= MAX_IMAGE_BYTES && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
}

function loadOpenGymCatalogue() {
  const list = []
  for (const f of fs.readdirSync(CAT_EX_DIR).sort()) {
    if (!/^\d{4,5}\.json$/.test(f)) continue
    const ex = JSON.parse(fs.readFileSync(path.join(CAT_EX_DIR, f), 'utf8'))
    if (ex.variantOf) continue
    list.push(ex)
  }
  return list
}

function addToIndex(map, key, val) {
  if (!key) return
  if (!map.has(key)) map.set(key, [])
  map.get(key).push(val)
}

function main() {
  const customDir = process.env.FREE_EXERCISE_DB_DIR ? path.resolve(process.env.FREE_EXERCISE_DB_DIR) : null
  const tmpDir = customDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'free-exercise-db-'))
  const sourceDir = customDir || path.join(tmpDir, 'repo')

  try {
    if (!customDir) {
      console.log(`Cloning ${REPO_URL} (shallow)...`)
      execFileSync('git', ['clone', '--depth', '1', '--quiet', REPO_URL, sourceDir], { stdio: 'inherit' })
    }

    const exercisesJsonPath = path.join(sourceDir, 'dist', 'exercises.json')
    const imagesRoot = path.resolve(sourceDir, 'exercises')
    if (!fs.existsSync(exercisesJsonPath) || !fs.existsSync(imagesRoot)) {
      throw new Error(`Invalid free-exercise-db directory: ${sourceDir}`)
    }
    const realImagesRoot = fs.realpathSync(imagesRoot)

    const fedb = JSON.parse(fs.readFileSync(exercisesJsonPath, 'utf8'))
    const ogExercises = loadOpenGymCatalogue()

    const exactIndex = new Map()
    const synExactIndex = new Map()
    const tokenIndex = new Map()
    const synTokenIndex = new Map()
    const looseTokenIndex = new Map()
    const modTokenIndex = new Map()

    for (const ex of ogExercises) {
      addToIndex(exactIndex, normalizeBase(ex.name), ex)
      addToIndex(synExactIndex, normalizeSynonyms(ex.name), ex)
      addToIndex(tokenIndex, normalizeTokensKey(ex.name), ex)
      addToIndex(synTokenIndex, normalizeTokensKey(ex.name, { useSynonyms: true }), ex)
      addToIndex(looseTokenIndex, normalizeTokensKey(ex.name, { stripPosition: true, useSynonyms: true }), ex)
      const modKey = normalizeTokensKey(ex.name, { stripModifiers: true, useSynonyms: true })
      if (modKey.split(' ').length >= 2) addToIndex(modTokenIndex, modKey, ex)
    }

    const matches = new Map() // ogId -> fedbEntry
    const usedFedbIds = new Set()

    const tryMatch = (entry, candidates, checkCompatibility = false) => {
      const pick = candidates.find(ex =>
        !matches.has(ex.id) &&
        (!checkCompatibility || (bodyPartsCompatible(entry, ex) && equipmentCompatible(entry, ex)))
      )
      if (pick) {
        matches.set(pick.id, entry)
        usedFedbIds.add(entry.id)
        return true
      }
      return false
    }

    // Pass 1: Exact normalized name match
    for (const entry of fedb) {
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue
      tryMatch(entry, exactIndex.get(normalizeBase(entry.name)) || [], false)
    }

    // Pass 2: Singular/plural + synonym + token-reordered match with compatibility
    for (const entry of fedb) {
      if (usedFedbIds.has(entry.id)) continue
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue
      const candidates = [
        ...(synExactIndex.get(normalizeSynonyms(entry.name)) || []),
        ...(tokenIndex.get(normalizeTokensKey(entry.name)) || []),
        ...(synTokenIndex.get(normalizeTokensKey(entry.name, { useSynonyms: true })) || []),
      ]
      tryMatch(entry, candidates, true)
    }

    // Pass 3: Prepend mapped equipment prefix when matching openGym naming convention
    for (const entry of fedb) {
      if (usedFedbIds.has(entry.id)) continue
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue
      const eqKey = String(entry.equipment || '').toLowerCase()
      const prefix = FEDB_EQ_PREFIX[eqKey] || ''
      if (!prefix) continue
      const combined = `${prefix} ${entry.name}`
      const candidates = [
        ...(exactIndex.get(normalizeBase(combined)) || []),
        ...(synExactIndex.get(normalizeSynonyms(combined)) || []),
        ...(synTokenIndex.get(normalizeTokensKey(combined, { useSynonyms: true })) || []),
      ]
      tryMatch(entry, candidates, true)
    }

    // Pass 4: strip position words (standing/seated/lying/bent-over) with strict eq+bodyPart
    for (const entry of fedb) {
      if (usedFedbIds.has(entry.id)) continue
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue
      const eqKey = String(entry.equipment || '').toLowerCase()
      const prefix = FEDB_EQ_PREFIX[eqKey] || ''
      const variants = prefix ? [entry.name, `${prefix} ${entry.name}`] : [entry.name]
      for (const v of variants) {
        const candidates = looseTokenIndex.get(normalizeTokensKey(v, { stripPosition: true, useSynonyms: true })) || []
        if (tryMatch(entry, candidates, true)) break
      }
    }

    // Pass 5: strip grip/modifier words when strict eq+bodyPart holds and >= 2 tokens match
    for (const entry of fedb) {
      if (usedFedbIds.has(entry.id)) continue
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue
      const eqKey = String(entry.equipment || '').toLowerCase()
      const prefix = FEDB_EQ_PREFIX[eqKey] || ''
      const variants = prefix ? [entry.name, `${prefix} ${entry.name}`] : [entry.name]
      for (const v of variants) {
        const key = normalizeTokensKey(v, { stripModifiers: true, useSynonyms: true })
        if (!key || key.split(' ').length < 2) continue
        const candidates = modTokenIndex.get(key) || []
        if (tryMatch(entry, candidates, true)) break
      }
    }

    // Prepare clean output directory
    fs.rmSync(MEDIA_DIR, { recursive: true, force: true })
    fs.mkdirSync(FRAMES_DIR, { recursive: true })

    const manifestExercises = {}
    let totalFrames = 0
    let totalBytes = 0

    for (const ogId of [...matches.keys()].sort()) {
      const entry = matches.get(ogId)
      const copied = []
      const targetExDir = path.join(FRAMES_DIR, ogId)

      entry.images.forEach((relImg, idx) => {
        if (typeof relImg !== 'string' || relImg.includes('..') || path.isAbsolute(relImg)) {
          throw new Error(`Unsafe image path in free-exercise-db (${entry.id}): ${relImg}`)
        }
        const resolved = path.resolve(imagesRoot, relImg)
        if (!resolved.startsWith(imagesRoot + path.sep)) {
          throw new Error(`Path traversal rejected for ${entry.id}: ${relImg}`)
        }
        if (!fs.existsSync(resolved)) return
        const realResolved = fs.realpathSync(resolved)
        if (!realResolved.startsWith(realImagesRoot + path.sep)) {
          throw new Error(`Symlink escape rejected for ${entry.id}: ${relImg}`)
        }
        const buf = fs.readFileSync(realResolved)
        if (!isValidJpeg(buf)) {
          throw new Error(`Invalid or oversized JPEG for ${entry.id}: ${relImg}`)
        }
        fs.mkdirSync(targetExDir, { recursive: true })
        const outName = `${idx}.jpg`
        const outFile = path.join(targetExDir, outName)
        fs.writeFileSync(outFile, buf)
        copied.push(`frames/${ogId}/${outName}`)
        totalFrames++
        totalBytes += buf.length
      })

      if (copied.length > 0) {
        manifestExercises[ogId] = copied
      }
    }

    const matchedCount = Object.keys(manifestExercises).length
    const manifest = {
      v: 1,
      provider: 'free-exercise-db',
      license: 'Unlicense',
      mode: 'frames',
      count: matchedCount,
      exercises: manifestExercises,
    }
    fs.writeFileSync(path.join(MEDIA_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

    const notice = `# Exercise Media Notice

All commercial GymVisual media assets previously included in upstream openGym were removed from this repository.

## Public-Domain Exercise Photographs (\`free-exercise-db\`)

Bundled exercise photographs in \`catalogue/media/frames/\` are sourced from [**yuhonas/free-exercise-db**](https://github.com/yuhonas/free-exercise-db) and are dedicated to the public domain under **The Unlicense**:

\`\`\`text
${UNLICENSE_TEXT}
\`\`\`
`
    fs.writeFileSync(path.join(MEDIA_DIR, 'NOTICE.md'), notice)

    const sizeMb = (totalBytes / (1024 * 1024)).toFixed(2)
    console.log(
      `free-exercise-db import complete: ${fedb.length} source entries, ` +
      `${matchedCount} matched openGym exercises, ${totalFrames} frames copied (${sizeMb} MB).`
    )
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
}

main()
