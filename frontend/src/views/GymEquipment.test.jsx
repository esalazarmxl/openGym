// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GymEquipment from './GymEquipment.jsx'
import { applyGymEquipmentToState, canManageGymEquipment, syncPrimaryGymEquipment } from '../lib/gym-equipment-sync.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  user: null,
  S: { workouts: [{ id: 'w1' }], routines: [{ id: 'r1' }], equipProfiles: [], activeEquipId: null, equipFilterOn: false },
  toast: vi.fn(),
  getGymEquipment: vi.fn(),
  putGymEquipment: vi.fn(),
}))

vi.mock('../store/useStore.js', () => {
  const snap = () => ({
    user: mocks.user,
    S: mocks.S,
    update: fn => {
      const next = structuredClone(mocks.S)
      fn(next)
      mocks.S = next
    },
  })
  const useStore = sel => (sel ? sel(snap()) : snap())
  useStore.getState = snap
  return { useStore }
})

vi.mock('../store/useUI.js', () => {
  const snap = () => ({ toast: mocks.toast })
  const useUI = sel => (sel ? sel(snap()) : snap())
  useUI.getState = snap
  return { useUI }
})

vi.mock('../lib/api.js', () => ({
  getGymEquipment: (...a) => mocks.getGymEquipment(...a),
  putGymEquipment: (...a) => mocks.putGymEquipment(...a),
}))

describe('GymEquipment & branch equipment sync', () => {
  let host, root

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    mocks.toast.mockReset()
    mocks.getGymEquipment.mockReset()
    mocks.putGymEquipment.mockReset()
    mocks.S = { workouts: [{ id: 'w1' }], routines: [{ id: 'r1' }], equipProfiles: [], activeEquipId: null, equipFilterOn: false }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('auto-syncs primary branch equipment without overwriting personal history', async () => {
    const user = {
      id: 'u1',
      activeTenant: {
        tenantId: 'org1',
        gyms: [{ id: 'gym-a', name: 'Downtown Branch' }],
        trainingRoles: { gyms: [{ gymId: 'gym-a', role: 'member', canManageEquipment: false }] },
      },
    }
    const fetchProfile = vi.fn().mockResolvedValue({
      gymId: 'gym-a',
      equipment: ['barbell', 'dumbbell'],
      machines: ['leg press'],
      kit: ['bench'],
      updatedAt: '2026-11-26T10:00:00Z',
    })
    let state = { workouts: [{ id: 'w1' }], routines: [{ id: 'r1' }], exWeights: { 1: 100 }, equipProfiles: [] }
    await syncPrimaryGymEquipment({ user, update: mut => mut(state), fetchProfile })

    expect(state.workouts).toEqual([{ id: 'w1' }])
    expect(state.routines).toEqual([{ id: 'r1' }])
    expect(state.exWeights).toEqual({ 1: 100 })
    expect(state.activeEquipId).toBe('gym:gym-a')
    expect(state.equipFilterOn).toBe(true)
    expect(state.equipProfiles[0].equipment).toEqual(['barbell', 'dumbbell'])
    expect(canManageGymEquipment(user, 'gym-a')).toBe(false)
    expect(applyGymEquipmentToState(state, { id: 'gym-a', name: 'Downtown Branch' }, { updatedAt: '2026-11-26T10:00:00Z' })).toBe(false)
  })

  it('allows lead or admin to edit and save branch equipment', async () => {
    mocks.user = {
      id: 'lead-1',
      activeTenant: {
        gyms: [{ id: 'gym-a', name: 'North Studio' }],
        trainingRoles: { gyms: [{ gymId: 'gym-a', role: 'lead', canManageEquipment: true }] },
      },
    }
    mocks.getGymEquipment.mockResolvedValue({ gymId: 'gym-a', equipment: ['barbell'], machines: [], kit: [] })
    mocks.putGymEquipment.mockResolvedValue({ gymId: 'gym-a', equipment: ['barbell', 'dumbbell'], machines: [], kit: [], updatedAt: '2026-11-26T11:00:00Z' })

    await act(async () => {
      root.render(<GymEquipment />)
    })

    expect(host.textContent).toContain('Lead editor')
    const switches = host.querySelectorAll('[role="switch"]')
    expect(switches.length).toBeGreaterThan(0)
    const dumbbellSwitch = [...switches].find(s => s.getAttribute('aria-label') === 'dumbbell')
    expect(dumbbellSwitch).toBeTruthy()

    await act(async () => { dumbbellSwitch.click() })
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent.includes('Save branch equipment'))
    expect(saveBtn).toBeTruthy()
    await act(async () => { saveBtn.click() })

    expect(mocks.putGymEquipment).toHaveBeenCalledTimes(1)
    expect(mocks.putGymEquipment.mock.calls[0][0]).toBe('gym-a')
    expect(mocks.putGymEquipment.mock.calls[0][1].equipment).toContain('dumbbell')
    expect(mocks.toast).toHaveBeenCalledWith('Branch equipment saved.')
  })

  it('shows read-only view for trainers and members', async () => {
    mocks.user = {
      id: 'trainer-1',
      activeTenant: {
        gyms: [{ id: 'gym-a', name: 'North Studio' }],
        trainingRoles: { gyms: [{ gymId: 'gym-a', role: 'trainer', canManageEquipment: false }] },
      },
    }
    mocks.getGymEquipment.mockResolvedValue({ gymId: 'gym-a', equipment: ['barbell'], machines: [], kit: [] })

    await act(async () => {
      root.render(<GymEquipment />)
    })

    expect(host.textContent).toContain('Read-only branch profile')
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(0)
    expect(host.textContent).not.toContain('Save branch equipment')
    expect(host.textContent).toContain('Available')
  })
})
