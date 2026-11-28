import { useEffect, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { getGymEquipment, putGymEquipment } from '../lib/api.js'
import { ALL_EQUIPMENT } from '../lib/equipment.js'
import { t } from '../lib/i18n.js'
import { applyGymEquipmentToState, canManageGymEquipment, primaryGymOf } from '../lib/gym-equipment-sync.js'
import Icon from '../components/Icon.jsx'
import { Button, Row, Section, SelectRow, Switch } from '../components/ui.jsx'

export default function GymEquipment({ embedded = false, onBack }) {
  const user = useStore(s => s.user)
  const update = useStore(s => s.update)
  const toast = useUI(s => s.toast)

  const gyms = Array.isArray(user?.activeTenant?.gyms) ? user.activeTenant.gyms.filter(g => g && g.id && !g.disabled) : []
  const defaultGym = primaryGymOf(user)
  const [gymId, setGymId] = useState(() => defaultGym?.id || gyms[0]?.id || '')
  const activeGym = gyms.find(g => g.id === gymId) || defaultGym || gyms[0] || null
  const currentGymId = activeGym?.id || ''

  const [profile, setProfile] = useState(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const editable = currentGymId ? canManageGymEquipment(user, currentGymId) : false

  useEffect(() => {
    if (!currentGymId) return
    let alive = true
    setLoading(true)
    setError('')
    getGymEquipment(currentGymId)
      .then(data => {
        if (!alive) return
        setProfile(data)
        update(s => { applyGymEquipmentToState(s, activeGym, data) })
      })
      .catch(e => {
        if (!alive) return
        setError(e?.message || t('Could not load branch equipment.'))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [currentGymId])

  if (!gyms.length) {
    if (embedded) return null
    return (
      <div className="narrow">
        <div className="hdr">
          {onBack && (
            <button className="iconbtn" data-back="/settings" onClick={onBack} aria-label={t('Settings')}>
              <Icon name="chevronLeft" />
            </button>
          )}
          <div style={{ flex: 1, marginInlineStart: onBack ? 12 : 0 }}>
            <h1>{t('Branch equipment')}</h1>
          </div>
        </div>
        <Section title={t('Branch equipment')}>
          <Row icon="house" iconTint="var(--blue)" title={t('No gym branch is linked to this account yet.')} />
        </Section>
      </div>
    )
  }

  const equipSet = new Set(Array.isArray(profile?.equipment) ? profile.equipment : [])

  const toggleItem = key => {
    if (!editable || !profile) return
    setProfile(prev => {
      const cur = new Set(Array.isArray(prev?.equipment) ? prev.equipment : [])
      if (cur.has(key)) cur.delete(key)
      else cur.add(key)
      return { ...prev, equipment: [...cur] }
    })
  }

  const onSave = async () => {
    if (!editable || !profile || !currentGymId || saving) return
    setSaving(true)
    setError('')
    try {
      const saved = await putGymEquipment(currentGymId, {
        accV: profile.accV ?? 3,
        equipment: Array.isArray(profile.equipment) ? profile.equipment : [],
        machines: Array.isArray(profile.machines) ? profile.machines : [],
        kit: Array.isArray(profile.kit) ? profile.kit : [],
        barDefaults: profile.barDefaults || {},
        plates: profile.plates || { kg: {}, lb: {} },
        dumbbells: profile.dumbbells || { kg: [], lb: [] },
        stackWeights: profile.stackWeights || {},
      })
      setProfile(saved)
      update(s => { applyGymEquipmentToState(s, activeGym, saved) })
      toast?.(t('Branch equipment saved.'))
    } catch (e) {
      const msg = e?.message || t('Could not save branch equipment.')
      setError(msg)
      toast?.(msg)
    } finally {
      setSaving(false)
    }
  }

  const content = (
    <>
      {gyms.length > 1 && (
        <Section title={t('Gym branch')}>
          <SelectRow
            icon="house"
            iconTint="var(--blue)"
            title={t('Branch')}
            value={currentGymId}
            onChange={setGymId}
            options={gyms.map(g => ({ value: g.id, label: g.name || g.id }))}
          />
        </Section>
      )}
      <Section
        title={t('Branch equipment')}
        footer={editable
          ? t('Changes apply to members signed in to this gym branch.')
          : t('Managed by your gym lead. Changes apply automatically when you sign in.')}
      >
        <Row
          icon={editable ? 'slider' : 'lock'}
          iconTint={editable ? 'var(--acc)' : 'var(--orange)'}
          title={activeGym?.name || currentGymId}
          subtitle={editable ? t('Lead editor') : t('Read-only branch profile')}
        />
        {loading && <Row icon="hourglass" iconTint="var(--grey)" title={t('Loading branch equipment…')} />}
        {error && <Row icon="warning" iconTint="var(--red)" title={error} />}
        {!loading && profile && ALL_EQUIPMENT.map(eq => {
          const has = equipSet.has(eq)
          return (
            <Row key={eq} icon="kettlebell" iconTint={has ? 'var(--green)' : 'var(--grey)'} title={t(eq)}>
              {editable
                ? <Switch checked={has} onChange={() => toggleItem(eq)} aria-label={t(eq)} />
                : <span className={'tag' + (has ? ' acc' : '')}>{has ? t('Available') : t('Not listed')}</span>}
            </Row>
          )
        })}
      </Section>
      {editable && profile && (
        <Button variant="primary" disabled={saving} onClick={onSave}>
          {saving ? t('Saving…') : t('Save branch equipment')}
        </Button>
      )}
    </>
  )

  if (embedded) return content
  return (
    <div className="narrow">
      <div className="hdr">
        {onBack && (
          <button className="iconbtn" data-back="/settings" onClick={onBack} aria-label={t('Settings')}>
            <Icon name="chevronLeft" />
          </button>
        )}
        <div style={{ flex: 1, marginInlineStart: onBack ? 12 : 0 }}>
          <h1>{t('Branch equipment')}</h1>
        </div>
      </div>
      {content}
    </div>
  )
}
