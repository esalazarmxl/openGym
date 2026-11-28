// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TENANT_CTX_KEY,
  applyTenantBranding,
  clearTenantContext,
  isMembershipBlockedOffline,
  loadTenantContext,
  sanitizeBranding,
  saveTenantContext,
} from './tenant-theme.js'
import { isFeatureEnabled } from './feature-flags.js'
import { isEmbeddedMode, parentReturnUrl } from './embedded.js'

describe('tenant-theme', () => {
  beforeEach(() => {
    localStorage.clear()
    applyTenantBranding(null)
  })
  afterEach(() => {
    localStorage.clear()
    applyTenantBranding(null)
  })

  it('sanitizes branding hex colors, contrast ink, displayName, and safe logoUrl', () => {
    const clean = sanitizeBranding({
      displayName: '  Apex\x00 Club  ',
      primaryColor: '#06B6D4',
      accentColor: '#8B5CF6',
      logoUrl: 'https://cdn.example.org/logo.png',
    })
    expect(clean).toEqual({
      displayName: 'Apex Club',
      logoUrl: 'https://cdn.example.org/logo.png',
      primaryColor: '#06b6d4',
      primaryContrast: '#0f172a',
      accentColor: '#8b5cf6',
    })

    const darkBtn = sanitizeBranding({ primaryColor: '#1e293b', logoUrl: 'javascript:alert(1)' })
    expect(darkBtn.primaryContrast).toBe('#ffffff')
    expect(darkBtn.logoUrl).toBeNull()

    const dataLogo = sanitizeBranding({ logoUrl: 'data:image/svg+xml,<svg/>', primaryColor: 'red' })
    expect(dataLogo).toBeNull()

    const relLogo = sanitizeBranding({ logoUrl: '/assets/brand.png' })
    expect(relLogo.logoUrl).toBe('/assets/brand.png')
    expect(sanitizeBranding({ logoUrl: '//evil.example/x.png' })).toBeNull()
  })

  it('applies and clears CSS variables on documentElement', () => {
    applyTenantBranding({ primaryColor: '#06b6d4', accentColor: '#8b5cf6' })
    const st = document.documentElement.style
    expect(st.getPropertyValue('--org-primary')).toBe('#06b6d4')
    expect(st.getPropertyValue('--org-primary-contrast')).toBe('#0f172a')
    expect(st.getPropertyValue('--org-accent')).toBe('#8b5cf6')
    expect(document.documentElement.dataset.tenantBrand).toBe('1')

    clearTenantContext()
    expect(st.getPropertyValue('--org-primary')).toBe('')
    expect(document.documentElement.dataset.tenantBrand).toBeUndefined()
  })

  it('persists and loads tenant context under og_tenant_ctx_v1', () => {
    saveTenantContext({
      tenantId: 'org-1',
      branding: { displayName: 'Iron Club', primaryColor: '#10b981' },
      gyms: [{ id: 'g-1', name: 'Main' }],
      membershipStatus: 'active',
      membershipExpiresAt: '2099-01-01T00:00:00Z',
    })
    expect(localStorage.getItem(TENANT_CTX_KEY)).toContain('org-1')
    const loaded = loadTenantContext()
    expect(loaded.tenantId).toBe('org-1')
    expect(loaded.branding.displayName).toBe('Iron Club')
    expect(loaded.gyms).toEqual([{ id: 'g-1', name: 'Main' }])

    clearTenantContext()
    expect(loadTenantContext()).toBeNull()
  })

  it('evaluates offline membership blocking status and expiry accurately', () => {
    const now = Date.parse('2026-11-26T12:00:00Z')
    expect(isMembershipBlockedOffline(null, now)).toBe(false)
    expect(isMembershipBlockedOffline({ membershipStatus: 'active', membershipExpiresAt: '2026-12-01T00:00:00Z' }, now)).toBe(false)
    expect(isMembershipBlockedOffline({ membershipStatus: 'expired' }, now)).toBe(true)
    expect(isMembershipBlockedOffline({ membershipStatus: 'suspended' }, now)).toBe(true)
    expect(isMembershipBlockedOffline({ membershipStatus: 'active', membershipExpiresAt: '2026-11-26T11:00:00Z' }, now)).toBe(true)
  })

  it('resolves feature flags and embedded helpers with safe defaults', () => {
    expect(isFeatureEnabled(null, 'checkin')).toBe(true)
    expect(isFeatureEnabled({ features: { checkin: false, memberMediaUploads: false } }, 'checkin')).toBe(false)
    expect(isFeatureEnabled({ features: { memberMediaUploads: false } }, 'member_media_uploads')).toBe(false)
    expect(isFeatureEnabled({ features: { seasonalThemes: false } }, 'seasonal_themes')).toBe(false)
    expect(isEmbeddedMode({ features: { embeddedPwa: true } })).toBe(true)
    expect(parentReturnUrl()).toBe('/')
  })
})
