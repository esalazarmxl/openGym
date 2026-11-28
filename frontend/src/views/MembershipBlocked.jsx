import Icon from '../components/Icon.jsx'
import { t } from '../lib/i18n.js'
import { parentReturnLabel, parentReturnUrl } from '../lib/embedded.js'

export default function MembershipBlocked({ status = 'expired' }) {
  const suspended = status === 'suspended' || status === 'membership-suspended'
  const returnUrl = parentReturnUrl()
  const returnLabel = parentReturnLabel() || t('Back to platform')

  return (
    <div className="membership-blocked">
      <div className="card membership-blocked-card">
        <div className="membership-blocked-icon" aria-hidden="true">
          <Icon name="lock" />
        </div>
        <h1 className="membership-blocked-title">
          {suspended ? t('Your gym membership is paused') : t('Your gym membership has expired')}
        </h1>
        <p className="membership-blocked-body">
          {suspended
            ? t('Renew or reactivate your gym membership in the platform portal to continue training here.')
            : t('Renew your gym membership in the platform portal to resume syncing and gym access.')}
        </p>
        <p className="membership-blocked-body">
          {t('Your personal workout history and progress stay safely preserved.')}
        </p>
        <a className="btn primary" href={returnUrl}>
          <Icon name="chevronLeft" />
          <span>{returnLabel}</span>
        </a>
      </div>
    </div>
  )
}
