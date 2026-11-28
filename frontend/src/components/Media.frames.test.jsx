// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Media, { Thumb } from './Media.jsx'
import { _resetMediaManifestForTest } from '../lib/media-manifest.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const storeState = vi.hoisted(() => ({
  S: { gifSize: 'full', body: 'male', exMedia: {} },
  update: fn => fn(storeState.S),
}))

vi.mock('../store/useStore.js', () => {
  const useStore = sel => (sel ? sel(storeState) : storeState)
  useStore.getState = () => storeState
  return { useStore }
})

vi.mock('./Animations.jsx', () => ({
  useAnimSources: () => ({ sources: [], still: false }),
}))

describe('Media 2-frame free-exercise-db mode', () => {
  let host, root

  beforeEach(() => {
    vi.useFakeTimers()
    storeState.S = { gifSize: 'full', body: 'male', exMedia: {} }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })))
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    _resetMediaManifestForTest(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('alternates between 2 frames every 1200ms and pauses on tap', () => {
    _resetMediaManifestForTest({
      v: 1,
      mode: 'frames',
      exercises: { 1038: ['frames/1038/0.jpg', 'frames/1038/1.jpg'] },
    })

    act(() => root.render(<Media ex={{ id: 1038, n: 'Barbell Curl', eq: 'barbell', gif: 'x.mp4', img: 'x.webp' }} minimizable />))
    const imgs = host.querySelectorAll('.exmedia-stage img.exmedia-frame')
    expect(imgs).toHaveLength(2)
    expect(imgs[0].getAttribute('src')).toBe('exercise-media/frames/1038/0.jpg')
    expect(imgs[1].getAttribute('src')).toBe('exercise-media/frames/1038/1.jpg')
    expect(imgs[0].style.opacity).toBe('1')
    expect(imgs[1].style.opacity).toBe('0')

    act(() => { vi.advanceTimersByTime(1200) })
    expect(imgs[0].style.opacity).toBe('0')
    expect(imgs[1].style.opacity).toBe('1')

    // Tap pauses alternation and resets to frame 0
    act(() => { host.querySelector('.exmedia').click() })
    expect(imgs[0].style.opacity).toBe('1')
    act(() => { vi.advanceTimersByTime(2400) })
    expect(imgs[0].style.opacity).toBe('1')
    expect(host.querySelector('.gifhint').textContent).toContain('tap to play')
  })

  it('respects prefers-reduced-motion: reduce and gifSize mini/off', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })))
    _resetMediaManifestForTest({
      v: 1,
      mode: 'frames',
      exercises: { 1038: ['frames/1038/0.jpg', 'frames/1038/1.jpg'] },
    })
    storeState.S.gifSize = 'mini'
    act(() => root.render(<Media ex={{ id: 1038, n: 'Barbell Curl' }} minimizable />))
    expect(host.querySelector('.exmedia.mini')).toBeTruthy()
    expect(host.querySelector('.gifhint')).toBeNull()
    const imgs = host.querySelectorAll('.exmedia-stage img.exmedia-frame')
    act(() => { vi.advanceTimersByTime(2400) })
    expect(imgs[0].style.opacity).toBe('1')

    storeState.S.gifSize = 'off'
    act(() => root.render(<Media ex={{ id: 1038, n: 'Barbell Curl' }} minimizable />))
    expect(host.querySelector('.exmedia')).toBeNull()
  })

  it('renders single static frame without hint when only 1 frame exists', () => {
    _resetMediaManifestForTest({
      v: 1,
      mode: 'frames',
      exercises: { 55: ['frames/55/0.jpg'] },
    })
    act(() => root.render(<Media ex={{ id: 55, n: 'Plank' }} />))
    expect(host.querySelector('.exmedia-stage')).toBeNull()
    expect(host.querySelector('.exmedia img')?.getAttribute('src')).toBe('exercise-media/frames/55/0.jpg')
    expect(host.querySelector('.gifhint')).toBeNull()
  })

  it('renders neutral dumbbell placeholder for unbundled exercises with zero img requests', () => {
    _resetMediaManifestForTest({
      v: 1,
      mode: 'frames',
      exercises: {},
    })
    act(() => root.render(
      <>
        <Media ex={{ id: 9999, n: 'Unbundled Move', gif: '9999.mp4', img: '9999.webp' }} />
        <Thumb ex={{ id: 9999, n: 'Unbundled Move', img: '9999.webp' }} />
      </>
    ))
    expect(host.querySelectorAll('img')).toHaveLength(0)
    expect(host.querySelector('.exmedia.broken .exmedia-x [data-icon="dumbbell"]')).toBeTruthy()
    expect(host.querySelector('.thumb-x [data-icon="dumbbell"]')).toBeTruthy()
  })
})
