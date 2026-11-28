// @vitest-environment happy-dom
// Track QA-3: Offline-First PWA ("Airplane Mode") & Accessibility E2E Suite.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stampSw } from '../../scripts/sw-stamp.mjs'
import { mergeStates, stampChange } from './sync-merge.js'
import {
  TENANT_CTX_KEY,
  applyTenantBranding,
  clearTenantContext,
  isMembershipBlockedOffline,
  loadTenantContext,
  sanitizeBranding,
  saveTenantContext,
} from './tenant-theme.js'
import { applyGymEquipmentToState } from './gym-equipment-sync.js'
import MembershipBlocked from '../views/MembershipBlocked.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const STATE_KEY = 'gym_state_v1'
const FRONTEND_ROOT = import.meta.dirname ? resolve(import.meta.dirname, '../..') : process.cwd()
const SW_PATH = resolve(FRONTEND_ROOT, 'public/sw.js')
const MEMBERSHIP_BLOCKED_PATH = resolve(FRONTEND_ROOT, 'src/views/MembershipBlocked.jsx')
const GYM_EQUIPMENT_PATH = resolve(FRONTEND_ROOT, 'src/views/GymEquipment.jsx')

const swRaw = readFileSync(SW_PATH, 'utf8')

const settle = () => new Promise(r => setImmediate(r))

function manualClock() {
  let now = 0
  let id = 0
  const timers = new Map()
  return {
    setTimeout: (fn, ms) => {
      timers.set(++id, { at: now + (ms || 0), fn })
      return id
    },
    clearTimeout: t => {
      timers.delete(t)
    },
    async advance(ms) {
      now += ms
      for (const [k, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && timers.has(k)) {
          timers.delete(k)
          t.fn()
        }
      }
      await settle()
    },
  }
}

function createSubpathSwHarness({
  scriptUrl = 'https://app.example/train/sw.js',
  stamp = 'qa3build01',
  lazy = ['./assets/Ingest-AbCd1234.js', './assets/Coach-EfGh5678.js'],
  fetchHandler,
  initialCaches = new Map(),
} = {}) {
  const stampedSw = stampSw(swRaw, { stamp, lazy })
  const baseUrl = new URL(scriptUrl)
  const keyOf = req => (typeof req === 'string' ? new URL(req, baseUrl).href : req.url)

  const makeCache = () => {
    const store = new Map()
    return {
      async match(req) {
        const hit = store.get(keyOf(req))
        return hit ? hit.clone() : undefined
      },
      async put(req, res) {
        const k = keyOf(req)
        store.delete(k)
        store.set(k, res)
      },
      async add(req) {
        const res = await context.fetch(req)
        if (!res.ok) throw new Error(`cache.add failed: ${res.status}`)
        await this.put(req, res)
      },
      async keys() {
        return [...store.keys()].map(url => ({ url }))
      },
      async delete(req) {
        return store.delete(keyOf(req))
      },
      urls() {
        return [...store.keys()]
      },
    }
  }

  const cachesMap = new Map(initialCaches)
  const caches = {
    async open(name) {
      if (!cachesMap.has(name)) cachesMap.set(name, makeCache())
      return cachesMap.get(name)
    },
    async keys() {
      return [...cachesMap.keys()]
    },
    async delete(name) {
      return cachesMap.delete(name)
    },
    async match(req) {
      for (const c of cachesMap.values()) {
        const hit = await c.match(req)
        if (hit) return hit
      }
      return undefined
    },
  }

  const listeners = {}
  let skipWaitingCalled = false
  let claimCalled = false
  const self = {
    addEventListener: (type, cb) => {
      listeners[type] = cb
    },
    skipWaiting: () => {
      skipWaitingCalled = true
    },
    clients: {
      claim: async () => {
        claimCalled = true
      },
    },
    registration: {},
  }

  const clock = manualClock()
  const fetched = []
  const context = {
    self,
    caches,
    location: baseUrl,
    URL,
    Response,
    Headers,
    DOMException,
    AbortController,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    console,
    fetch: async (req, opts) => {
      const url = keyOf(req)
      fetched.push(url)
      return fetchHandler(url, opts)
    },
  }

  vm.createContext(context)
  vm.runInContext(stampedSw, context)

  return {
    cacheName: `opengym-rt-${stamp}`,
    mediaCacheName: 'opengym-media-v1',
    cachesMap,
    caches,
    clock,
    fetched,
    wasSkipWaitingCalled: () => skipWaitingCalled,
    wasClaimCalled: () => claimCalled,
    async install() {
      let p
      listeners.install({ waitUntil: promise => { p = promise } })
      await p
    },
    async activate() {
      let p
      listeners.activate({ waitUntil: promise => { p = promise } })
      await p
    },
    async dispatchFetch(url, { method = 'GET', mode = 'cors', headers = {} } = {}) {
      let responded = null
      const pending = []
      const event = {
        request: { url, method, mode, headers: new Headers(headers) },
        respondWith: promise => { responded = promise },
        waitUntil: promise => { pending.push(promise) },
      }
      listeners.fetch(event)
      if (!responded) return { intercepted: false, responsePromise: null, pending }
      return {
        intercepted: true,
        responsePromise: responded,
        settlePending: async () => {
          await Promise.all(pending)
          await settle()
          await Promise.all(pending)
        },
      }
    },
  }
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '')
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function wcagContrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe('Track QA-3: Offline-First PWA ("Airplane Mode") & Accessibility E2E', () => {
  beforeEach(() => {
    localStorage.clear()
    applyTenantBranding(null)
  })

  afterEach(() => {
    localStorage.clear()
    applyTenantBranding(null)
  })

  describe('1. Service Worker Subpath (/train/) Offline Precache & Cache-First Media', () => {
    const SHELL_HTML = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="./assets/index-Css00001.css">',
      '</head><body><div id="root">openGym</div>',
      '<script type="module" src="./assets/index-Js000001.js"></script>',
      '</body></html>',
    ].join('')

    const EXPECTED_FONTS = [
      './fonts/inter-latin-400.woff2',
      './fonts/inter-latin-500.woff2',
      './fonts/inter-latin-600.woff2',
      './fonts/inter-latin-700.woff2',
      './fonts/outfit-latin-500.woff2',
      './fonts/outfit-latin-600.woff2',
      './fonts/outfit-latin-700.woff2',
    ]

    it('precaches shell, JS/CSS, lazy chunks, Inter/Outfit woff2 fonts, and exercise-media/manifest.json under /train/', async () => {
      let online = true
      const sw = createSubpathSwHarness({
        scriptUrl: 'https://app.example/train/sw.js',
        fetchHandler: async url => {
          if (!online) throw new TypeError('Failed to fetch')
          if (url === 'https://app.example/train/index.html') {
            return new Response(SHELL_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
          }
          if (url.endsWith('.js')) return new Response('console.log("chunk")', { status: 200, headers: { 'content-type': 'text/javascript' } })
          if (url.endsWith('.css')) return new Response('body{color:#fff}', { status: 200, headers: { 'content-type': 'text/css' } })
          if (url.endsWith('.woff2')) return new Response('WOFF2', { status: 200, headers: { 'content-type': 'font/woff2' } })
          if (url.endsWith('/exercise-media/manifest.json')) {
            return new Response(JSON.stringify({ version: 1, total: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response('not found', { status: 404 })
        },
      })

      // Seed an outdated build cache to verify activate sweeps old builds while keeping the new one.
      await sw.caches.open('opengym-rt-oldbuild0')
      await sw.install()
      expect(sw.wasSkipWaitingCalled()).toBe(true)

      await sw.activate()
      expect(sw.wasClaimCalled()).toBe(true)
      expect(await sw.caches.keys()).toEqual([sw.cacheName])

      const buildCache = sw.cachesMap.get(sw.cacheName)
      const cachedUrls = buildCache.urls()
      expect(cachedUrls).toEqual(expect.arrayContaining([
        'https://app.example/train/index.html',
        'https://app.example/train/assets/index-Js000001.js',
        'https://app.example/train/assets/index-Css00001.css',
        'https://app.example/train/assets/Ingest-AbCd1234.js',
        'https://app.example/train/assets/Coach-EfGh5678.js',
        ...EXPECTED_FONTS.map(f => new URL(f, 'https://app.example/train/sw.js').href),
        'https://app.example/train/exercise-media/manifest.json',
      ]))

      // API routes under /train/api/ must bypass SW cache completely.
      expect((await sw.dispatchFetch('https://app.example/train/api/data')).intercepted).toBe(false)
      expect((await sw.dispatchFetch('https://app.example/train/api/data/rev')).intercepted).toBe(false)

      // Airplane mode: network fails with TypeError -> navigation returns cached shell.
      online = false
      const nav = await sw.dispatchFetch('https://app.example/train/workout', { mode: 'navigate' })
      expect(nav.intercepted).toBe(true)
      const offlineRes = await nav.responsePromise
      expect(offlineRes.status).toBe(200)
      expect(await offlineRes.text()).toBe(SHELL_HTML)
    })

    it('falls back to cached shell after NET_WAIT_MS (3000ms) when radio hangs silently', async () => {
      let deadRadio = false
      const sw = createSubpathSwHarness({
        scriptUrl: 'https://app.example/train/sw.js',
        fetchHandler: async url => {
          if (deadRadio) return new Promise(() => {})
          if (url === 'https://app.example/train/index.html') {
            return new Response(SHELL_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
          }
          return new Response('ok', { status: 200 })
        },
      })

      await sw.install()
      await sw.activate()

      deadRadio = true
      const nav = await sw.dispatchFetch('https://app.example/train/', { mode: 'navigate' })
      expect(nav.intercepted).toBe(true)

      await sw.clock.advance(2999)
      const beforeTimeout = await Promise.race([
        nav.responsePromise.then(() => 'settled'),
        settle().then(() => 'pending'),
      ])
      expect(beforeTimeout).toBe('pending')

      await sw.clock.advance(1)
      const timedOutRes = await nav.responsePromise
      expect(timedOutRes.status).toBe(200)
      expect(await timedOutRes.text()).toBe(SHELL_HTML)
    })

    it('serves exercise-media/frames/<id>/0.jpg cache-first from opengym-media-v1 offline', async () => {
      let online = true
      let networkCallsForFrame = 0
      const sw = createSubpathSwHarness({
        scriptUrl: 'https://app.example/train/sw.js',
        fetchHandler: async url => {
          if (!online) throw new TypeError('Failed to fetch')
          if (url.includes('/exercise-media/frames/0042/0.jpg')) {
            networkCallsForFrame++
            return new Response('JPEG_FRAME_0042', {
              status: 200,
              headers: { 'content-type': 'image/jpeg', 'content-length': '15' },
            })
          }
          if (url === 'https://app.example/train/index.html') {
            return new Response(SHELL_HTML, { status: 200, headers: { 'content-type': 'text/html' } })
          }
          return new Response('ok', { status: 200 })
        },
      })

      await sw.install()
      await sw.activate()

      const frameUrl = 'https://app.example/train/exercise-media/frames/0042/0.jpg'
      const first = await sw.dispatchFetch(frameUrl, { mode: 'no-cors' })
      const firstRes = await first.responsePromise
      await first.settlePending()
      expect(firstRes.status).toBe(200)
      expect(await firstRes.text()).toBe('JPEG_FRAME_0042')
      expect(networkCallsForFrame).toBe(1)

      const mediaCache = sw.cachesMap.get('opengym-media-v1')
      expect(mediaCache.urls()).toContain(frameUrl)

      // Go offline and request again -> answered directly from opengym-media-v1 without network.
      online = false
      const offline = await sw.dispatchFetch(frameUrl, { mode: 'no-cors' })
      const offlineRes = await offline.responsePromise
      await offline.settlePending()
      expect(offlineRes.status).toBe(200)
      expect(await offlineRes.text()).toBe('JPEG_FRAME_0042')
      expect(networkCallsForFrame).toBe(1)
    })
  })

  describe('2. Airplane Mode Workout Logging + Reconnect Field-by-Field Merge', () => {
    it('applies cached tenant branding offline, rejects XSS vectors, inherits gym equipment without erasing history, and merges offline workouts with newer server updates', () => {
      // Seed cached tenant context (og_tenant_ctx_v1) prior to going offline.
      saveTenantContext({
        tenantId: 'tenant-north',
        branding: {
          displayName: 'North Iron Club',
          logoUrl: '/train/uploads/north-logo.png',
          primaryColor: '#06b6d4',
          accentColor: '#8b5cf6',
        },
        gyms: [{ id: 'gym-downtown', name: 'Downtown Branch' }],
        membershipStatus: 'active',
        membershipExpiresAt: '2099-01-01T00:00:00Z',
      })

      const cachedTenant = loadTenantContext()
      expect(cachedTenant?.branding).toEqual({
        displayName: 'North Iron Club',
        logoUrl: '/train/uploads/north-logo.png',
        primaryColor: '#06b6d4',
        primaryContrast: '#0f172a',
        accentColor: '#8b5cf6',
      })

      applyTenantBranding(cachedTenant.branding)
      const rootStyle = document.documentElement.style
      expect(rootStyle.getPropertyValue('--org-primary')).toBe('#06b6d4')
      expect(rootStyle.getPropertyValue('--org-accent')).toBe('#8b5cf6')
      expect(rootStyle.getPropertyValue('--org-primary-contrast')).toBe('#0f172a')
      expect(document.documentElement.dataset.tenantBrand).toBe('1')

      // XSS vectors in branding fields must be rejected.
      const xssAttempt = sanitizeBranding({
        displayName: 'Safe\x00Name\x1f',
        logoUrl: 'javascript:alert(1)',
        primaryColor: 'red; background: url(javascript:alert(1))',
        accentColor: 'expression(alert(1))',
      })
      expect(xssAttempt).toEqual({
        displayName: 'SafeName',
        logoUrl: null,
        primaryColor: null,
        primaryContrast: null,
        accentColor: null,
      })
      expect(sanitizeBranding({ logoUrl: 'javascript:alert(1)' })).toBeNull()
      expect(sanitizeBranding({ logoUrl: 'data:text/html,<script>alert(1)</script>' })).toBeNull()
      expect(sanitizeBranding({ logoUrl: '//evil.example/logo.svg' })).toBeNull()

      // Applying an XSS-only branding object clears variables rather than injecting them.
      applyTenantBranding({ logoUrl: 'javascript:alert(1)', primaryColor: 'url(javascript:alert(1))' })
      expect(rootStyle.getPropertyValue('--org-primary')).toBe('')
      expect(rootStyle.getPropertyValue('--org-accent')).toBe('')
      expect(rootStyle.getPropertyValue('--org-primary-contrast')).toBe('')
      expect(document.documentElement.dataset.tenantBrand).toBeUndefined()

      // Re-apply clean cached branding for the active session.
      applyTenantBranding(cachedTenant.branding)

      // Base state synced before Airplane Mode.
      const baseState = {
        unit: 'kg',
        restSec: 90,
        sound: true,
        lang: 'en',
        week: { 1: ['r_push'] },
        dayPlan: {},
        workouts: [
          {
            id: 'w_prev',
            d: '2026-11-24',
            start: 1732440000000,
            end: 1732443600000,
            entries: [{ id: 'bench', target: { mode: 'reps' }, sets: [{ w: 80, r: 5, done: true }] }],
            _ts: 1000,
          },
        ],
        routines: [
          { id: 'r_push', name: 'Push Day', notes: 'Warm up shoulders', ex: ['bench'], _ts: 1000 },
        ],
        exWeights: { bench: { w: 80, d: '2026-11-24' } },
        equipProfiles: [],
        activeEquipId: null,
        equipFilterOn: false,
        _ts: 1000,
        _rev: 10,
      }

      // Inherit gym equipment profile without erasing existing workout history.
      const localState = JSON.parse(JSON.stringify(baseState))
      const applied = applyGymEquipmentToState(
        localState,
        { id: 'gym-downtown', name: 'Downtown Branch' },
        {
          equipment: ['barbell', 'dumbbell', 'cable'],
          machines: ['leg-press'],
          kit: ['bench'],
          updatedAt: '2026-11-26T08:00:00Z',
        },
      )
      expect(applied).toBe(true)
      expect(localState.workouts).toHaveLength(1)
      expect(localState.workouts[0].id).toBe('w_prev')
      expect(localState.exWeights.bench.w).toBe(80)
      expect(localState.activeEquipId).toBe('gym:gym-downtown')
      expect(localState.equipFilterOn).toBe(true)
      stampChange(baseState, localState, 1500)
      localState._ts = 1500

      // Airplane Mode: user logs a new workout offline and tweaks routine notes; persisted to gym_state_v1.
      const tOffline = 2000
      const offlinePrev = JSON.parse(JSON.stringify(localState))
      localState.workouts.push({
        id: 'w_offline',
        d: '2026-11-26',
        start: 1732610000000,
        end: 1732613000000,
        entries: [{ id: 'squat', target: { mode: 'reps' }, sets: [{ w: 120, r: 5, done: true }] }],
        _ts: tOffline,
      })
      localState.exWeights.squat = { w: 120, d: '2026-11-26' }
      localState.routines[0].notes = 'Paused reps on squats'
      stampChange(offlinePrev, localState, tOffline)
      localState._ts = tOffline
      localStorage.setItem(STATE_KEY, JSON.stringify(localState))

      // Meanwhile on another device/server: newer _rev and newer _ts with routine + config updates.
      const tServer = 3000
      const serverState = JSON.parse(JSON.stringify(baseState))
      serverState.restSec = 120
      serverState.routines[0].name = 'Push Day v2'
      serverState.routines.push({ id: 'r_pull', name: 'Pull Day', ex: ['row'], _ts: tServer })
      serverState.week = { 1: ['r_push'], 3: ['r_pull'] }
      stampChange(baseState, serverState, tServer)
      serverState._ts = tServer
      serverState._rev = 14

      // Reconnect: load gym_state_v1 from localStorage and merge with newer server revision.
      const persistedOffline = JSON.parse(localStorage.getItem(STATE_KEY))
      const merged = mergeStates(persistedOffline, serverState)

      // Preserves BOTH the offline logged workout AND prior history.
      expect(merged.workouts.map(w => w.id)).toEqual(['w_prev', 'w_offline'])
      expect(merged.workouts.find(w => w.id === 'w_offline')?.entries[0].sets[0].w).toBe(120)
      expect(merged.exWeights.squat).toEqual({ w: 120, d: '2026-11-26' })

      // Preserves server-side routine additions & config updates.
      expect(merged.restSec).toBe(120)
      expect(merged.week).toEqual({ 1: ['r_push'], 3: ['r_pull'] })
      expect(merged.routines.map(r => r.id)).toEqual(expect.arrayContaining(['r_push', 'r_pull']))

      // Field-by-field merge on shared routine r_push keeps server name AND offline notes.
      const mergedPush = merged.routines.find(r => r.id === 'r_push')
      expect(mergedPush.name).toBe('Push Day v2')
      expect(mergedPush.notes).toBe('Paused reps on squats')

      // Inherited gym equipment profile survives the merge too, and _rev is cleared for push.
      expect(merged.activeEquipId).toBe('gym:gym-downtown')
      expect(merged._rev).toBeUndefined()
    })
  })

  describe('3. Offline Membership Expiry Gate', () => {
    let host, root

    beforeEach(() => {
      host = document.createElement('div')
      document.body.appendChild(host)
      root = createRoot(host)
    })

    afterEach(() => {
      act(() => root.unmount())
      host.remove()
    })

    it('blocks expired member offline, renders <MembershipBlocked /> with 0 emojis and CTA, and keeps gym_state_v1 untouched', () => {
      const savedWorkoutState = {
        unit: 'kg',
        workouts: [{ id: 'w_keep', d: '2026-11-20', entries: [{ id: 'deadlift', sets: [{ w: 140, r: 5, done: true }] }] }],
        routines: [{ id: 'r1', name: 'Strength', ex: ['deadlift'] }],
        _ts: 1732100000000,
      }
      localStorage.setItem(STATE_KEY, JSON.stringify(savedWorkoutState))
      const rawBefore = localStorage.getItem(STATE_KEY)

      saveTenantContext({
        tenantId: 'tenant-north',
        branding: { displayName: 'North Iron Club', primaryColor: '#06b6d4' },
        membershipStatus: 'active',
        membershipExpiresAt: '2026-11-25T00:00:00Z',
      })

      const nowOffline = Date.parse('2026-11-26T12:00:00Z')
      const ctx = loadTenantContext()
      expect(isMembershipBlockedOffline(ctx, nowOffline)).toBe(true)

      act(() => {
        root.render(<MembershipBlocked status="expired" />)
      })

      expect(host.textContent).toContain('Your gym membership has expired')
      expect(host.textContent).toContain('Your personal workout history and progress stay safely preserved.')
      const cta = host.querySelector('a.btn.primary')
      expect(cta).toBeTruthy()
      expect(cta.textContent).toContain('Back to platform')
      expect(cta.getAttribute('href')).toBe('/')

      // Zero emojis in rendered MembershipBlocked view.
      expect(host.textContent).not.toMatch(/\p{Extended_Pictographic}/u)

      // gym_state_v1 in localStorage remains byte-for-byte untouched.
      expect(localStorage.getItem(STATE_KEY)).toBe(rawBefore)
    })

    it('never blocks staff (membershipStatus: "staff_exempt") offline even with no or past membershipExpiresAt', () => {
      const nowOffline = Date.parse('2026-11-26T12:00:00Z')

      saveTenantContext({
        tenantId: 'tenant-north',
        membershipStatus: 'staff_exempt',
        membershipExpiresAt: null,
      })
      expect(isMembershipBlockedOffline(loadTenantContext(), nowOffline)).toBe(false)

      saveTenantContext({
        tenantId: 'tenant-north',
        membershipStatus: 'staff_exempt',
        membershipExpiresAt: '2020-01-01T00:00:00Z',
      })
      expect(isMembershipBlockedOffline(loadTenantContext(), nowOffline)).toBe(false)
    })
  })

  describe('4. WCAG AA Contrast & Zero-Emoji Verification', () => {
    it('meets WCAG AA (>= 4.5:1) relative luminance contrast for #f59e0b/#0f172a and #06b6d4/#0a0f1d', () => {
      const amberOnSlate = wcagContrastRatio('#f59e0b', '#0f172a')
      const cyanOnDeepNavy = wcagContrastRatio('#06b6d4', '#0a0f1d')

      expect(amberOnSlate).toBeGreaterThanOrEqual(4.5)
      expect(cyanOnDeepNavy).toBeGreaterThanOrEqual(4.5)

      // Tenant contrast ink resolver agrees on dark ink for both vibrant brand primaries.
      expect(sanitizeBranding({ primaryColor: '#f59e0b' }).primaryContrast).toBe('#0f172a')
      expect(sanitizeBranding({ primaryColor: '#06b6d4' }).primaryContrast).toBe('#0f172a')
    })

    it('contains zero emoji codepoints (\\p{Extended_Pictographic}) in MembershipBlocked.jsx and GymEquipment.jsx', () => {
      const membershipSrc = readFileSync(MEMBERSHIP_BLOCKED_PATH, 'utf8')
      const equipmentSrc = readFileSync(GYM_EQUIPMENT_PATH, 'utf8')

      expect(membershipSrc).not.toMatch(/\p{Extended_Pictographic}/u)
      expect(equipmentSrc).not.toMatch(/\p{Extended_Pictographic}/u)
    })
  })
})
