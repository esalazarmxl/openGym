// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import MembershipBlocked from './MembershipBlocked.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('MembershipBlocked view', () => {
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

  it('renders expired membership copy with preserved history note and parent link', () => {
    act(() => root.render(<MembershipBlocked status="expired" />))
    expect(host.textContent).toContain('Your gym membership has expired')
    expect(host.textContent).toContain('Your personal workout history and progress stay safely preserved.')
    const link = host.querySelector('a.btn.primary')
    expect(link?.getAttribute('href')).toBe('/')
    expect(link?.textContent).toContain('Back to platform')
    expect(host.querySelector('[data-icon="lock"]')).toBeTruthy()
  })

  it('renders paused copy when membership is suspended', () => {
    act(() => root.render(<MembershipBlocked status="suspended" />))
    expect(host.textContent).toContain('Your gym membership is paused')
    expect(host.textContent).toContain('Renew or reactivate your gym membership in the platform portal')
  })
})
