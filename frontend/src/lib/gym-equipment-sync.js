// Syncs the primary gym branch's equipment profile into useStore without overwriting personal history.
import { getGymEquipment } from './api.js'

export const gymProfileId = gymId => `gym:${gymId}`

export function primaryGymOf(user) {
  const gyms = user?.activeTenant?.gyms
  if (!Array.isArray(gyms)) return null
  return gyms.find(g => g && g.id && !g.disabled) || null
}

export function canManageGymEquipment(user, gymId) {
  if (!user) return false
  if (user.admin || user.activeTenant?.trainingRoles?.instanceAdmin) return true
  const roles = user.activeTenant?.trainingRoles?.gyms
  if (!Array.isArray(roles)) return false
  return roles.some(r => r && r.gymId === gymId && (r.role === 'lead' || r.canManageEquipment === true))
}

export function applyGymEquipmentToState(state, gym, profile) {
  if (!state || !gym?.id || !profile) return false
  const id = gymProfileId(gym.id)
  const list = Array.isArray(state.equipProfiles) ? [...state.equipProfiles] : []
  const idx = list.findIndex(p => p && (p.id === id || p.gymId === gym.id))
  const prev = idx >= 0 ? list[idx] : null
  if (prev && prev.updatedAt && profile.updatedAt && prev.updatedAt === profile.updatedAt && state.activeEquipId === id && state.equipFilterOn === true) {
    return false
  }
  const nextEntry = {
    ...(prev || {}),
    id,
    gymId: gym.id,
    name: gym.name || prev?.name || 'Gym',
    syncedFromGym: true,
    accV: Number.isInteger(profile.accV) ? profile.accV : 3,
    equipment: Array.isArray(profile.equipment) ? [...profile.equipment] : [],
    machines: Array.isArray(profile.machines) ? [...profile.machines] : [],
    kit: Array.isArray(profile.kit) ? [...profile.kit] : [],
    barDefaults: profile.barDefaults && typeof profile.barDefaults === 'object' ? { ...profile.barDefaults } : {},
    plates: profile.plates && typeof profile.plates === 'object' ? JSON.parse(JSON.stringify(profile.plates)) : { kg: {}, lb: {} },
    dumbbells: profile.dumbbells && typeof profile.dumbbells === 'object' ? JSON.parse(JSON.stringify(profile.dumbbells)) : { kg: [], lb: [] },
    stackWeights: profile.stackWeights && typeof profile.stackWeights === 'object' ? JSON.parse(JSON.stringify(profile.stackWeights)) : {},
    updatedAt: profile.updatedAt || null,
    updatedBy: profile.updatedBy || '',
  }
  if (idx >= 0) list[idx] = nextEntry
  else list.unshift(nextEntry)
  state.equipProfiles = list
  state.activeEquipId = id
  state.equipFilterOn = true
  return true
}

export async function syncPrimaryGymEquipment({ user, update, fetchProfile = getGymEquipment }) {
  const gym = primaryGymOf(user)
  if (!gym || typeof update !== 'function') return null
  try {
    const profile = await fetchProfile(gym.id)
    if (!profile) return null
    update(s => { applyGymEquipmentToState(s, gym, profile) })
    return profile
  } catch {
    return null
  }
}
