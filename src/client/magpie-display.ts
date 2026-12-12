import type {
  SubscriptionsSectionInjected,
  UsageCredit,
} from './SubscriptionsSection.js'

type Translate = SubscriptionsSectionInjected['t']

/** Localized Magpie card kind used consistently by Settings and the badge. */
export function magpieAccountKindLabel(t: Translate, kind: string): string {
  if (kind === 'plan') return t('magpieKindPlan')
  if (kind === 'balance') return t('magpieKindBalance')
  return t('magpieKindSubscription')
}

export function magpieCreditLabel(t: Translate, credit: UsageCredit): string {
  return (
    credit.label ??
    (credit.kind === 'balance' ? t('magpieBalance') : t('magpieCredit'))
  )
}
