// Tenant / deployment feature-flag resolution from /api/config.features.
import { isEmbeddedMode } from './embedded.js'

const CAMEL_MAP = {
  embedded_pwa: 'embeddedPwa',
  member_media_uploads: 'memberMediaUploads',
  checkin: 'checkin',
  seasonal_themes: 'seasonalThemes',
  coach: 'coach',
  library: 'library',
  ics_calendar: 'icsCalendar',
  integrations: 'integrations',
  api_tokens: 'apiTokens',
  mcp: 'mcp',
}

export function isFeatureEnabled(config, key) {
  if (key === 'embedded_pwa' || key === 'embeddedPwa') {
    return isEmbeddedMode(config)
  }
  const features = config?.features
  if (!features || typeof features !== 'object') return true
  const camel = CAMEL_MAP[key] || key
  if (camel in features) return features[camel] !== false
  if (key in features) return features[key] !== false
  return true
}
