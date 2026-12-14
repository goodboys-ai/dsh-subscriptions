import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resetActionBlock,
  resetActionTarget,
  resetConfirmationPercents,
  resetConfirmationWarningKey,
  resetConsumeMessageKey,
} from '../src/client/reset-action.js'
import { en, zh } from '../src/client/locales.js'
import type { EligibilityUsage } from '../src/reset-eligibility.js'

const now = 1000
const DAY = 24 * 60 * 60_000

function usage(
  percent: number,
  id: string | undefined = 'credit',
  plan = 'plus',
): EligibilityUsage {
  return {
    plan,
    windows: [{ kind: 'weekly', usedPercent: percent, resetsAt: 2000 }],
    resetCredits: [{ ...(id ? { id } : {}), expiresAt: 3000 }],
  }
}

function exhausted(
  sessionPercent: number,
  creditExpiresIn: number,
  weeklyPercent = 30,
  plan = 'plus',
): EligibilityUsage {
  return {
    plan,
    windows: [
      {
        kind: 'session',
        usedPercent: sessionPercent,
        resetsAt: now + 90 * 60_000,
      },
      { kind: 'weekly', usedPercent: weeklyPercent, resetsAt: now + 5 * DAY },
    ],
    resetCredits: [{ id: 'credit', expiresAt: now + creditExpiresIn }],
  }
}

test('reset action allows 80% and explains lower or missing usage', () => {
  assert.equal(resetActionBlock(usage(54), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(79.99), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(80), now), undefined)
  assert.equal(resetActionBlock(usage(92), now), undefined)
  assert.equal(resetActionBlock(usage(92), 4000), 'resetUseRefresh')
  assert.equal(resetActionBlock(usage(NaN), now), 'resetUseRefresh')
  assert.equal(resetActionBlock({ plan: 'plus' }, now), 'resetUseRefresh')
})

test('an exhausted 5h window allows only a credit expiring within 72h', () => {
  assert.equal(resetActionBlock(exhausted(100, 90 * 60_000), now), undefined)
  assert.equal(resetActionBlock(exhausted(100, 3 * DAY), now), undefined)
  assert.equal(
    resetActionBlock(exhausted(100, 3 * DAY + 1), now),
    'resetUseGuard',
  )
  assert.equal(
    resetActionBlock(exhausted(99, 90 * 60_000), now),
    'resetUseGuard',
  )
  const stale = exhausted(100, 90 * 60_000)
  stale.windows![0]!.resetsAt = now - 1
  assert.equal(resetActionBlock(stale, now), 'resetUseRefresh')
})

test('blank IDs and unknown expiry cannot enable the exception or a valid card', () => {
  const idLess = { expiresAt: now + DAY }
  const blankId = { id: '   ', expiresAt: now + DAY }
  const valid20d = { id: 'valid-20d', expiresAt: now + 20 * DAY }
  const mixed: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 100, resetsAt: now + 90 * 60_000 },
      { kind: 'weekly', usedPercent: 30, resetsAt: now + 5 * DAY },
    ],
    resetCredits: [idLess, blankId, valid20d],
  }
  assert.equal(resetActionTarget(mixed.resetCredits, now), valid20d)
  assert.equal(resetActionBlock(mixed, now), 'resetUseGuard')
  assert.equal(
    resetActionBlock({ ...mixed, resetCredits: [{ id: 'unknown-exp' }] }, now),
    'resetUseGuard',
  )

  // ID-less legacy rows keep a disabled restart hint on the earliest live row.
  const noIds = [{ expiresAt: now + 3 * DAY }, { expiresAt: now + DAY }]
  assert.equal(resetActionTarget(noIds, now), noIds[1])
  assert.equal(
    resetActionBlock({ ...usage(92, ''), resetCredits: noIds }, now),
    'resetUseRestart',
  )
})

test('plan coverage distinguishes Plus/Business, Pro, Go monthly, and unknown', () => {
  for (const plan of [
    'plus',
    'Plus',
    'team',
    'business',
    'business_standard',
    'Business Standard',
  ]) {
    assert.equal(resetActionBlock(usage(80, 'c', plan), now), undefined, plan)
    assert.equal(
      resetActionBlock(exhausted(100, 2 * DAY, 30, plan), now),
      undefined,
      `${plan} 5h`,
    )
  }
  for (const plan of [
    'pro',
    'Pro',
    'prolite',
    'pro_lite',
    'promax',
    'pro_max',
    'pro100',
    'pro_200',
    'Pro 500',
  ]) {
    assert.equal(resetActionBlock(usage(80, 'c', plan), now), undefined, plan)
    assert.equal(
      resetActionBlock(usage(79, 'c', plan), now),
      'resetUseGuardPro',
      `${plan} <80`,
    )
    assert.equal(
      resetActionBlock(exhausted(100, DAY, 40, plan), now),
      'resetUseGuardPro',
      `${plan} 5h excluded`,
    )
  }
  const goUsage = (
    usedPercent: number,
    windowDurationMs = 28 * DAY,
  ): EligibilityUsage => ({
    plan: 'go',
    windows: [
      {
        kind: 'other',
        windowDurationMs,
        usedPercent,
        resetsAt: now + 10 * DAY,
      },
    ],
    resetCredits: [{ id: 'c', expiresAt: now + DAY }],
  })
  assert.equal(resetActionBlock(goUsage(80), now), undefined)
  assert.equal(resetActionBlock(goUsage(85, 31 * DAY), now), undefined)
  assert.equal(resetActionBlock(goUsage(79, 30 * DAY), now), 'resetUseGuardGo')
  assert.equal(resetActionBlock(goUsage(95, 14 * DAY), now), 'resetUseRefresh')
  assert.equal(resetActionBlock(usage(95, 'c', 'go'), now), 'resetUseRefresh')
  for (const plan of [
    undefined,
    '',
    '  ',
    'free',
    'enterprise',
    'edu',
    'self_serve_business_usage_based',
  ]) {
    const candidate: EligibilityUsage = {
      ...(plan === undefined ? {} : { plan }),
      windows: [{ kind: 'weekly', usedPercent: 95, resetsAt: 2000 }],
      resetCredits: [{ id: 'c', expiresAt: 3000 }],
    }
    assert.equal(
      resetActionBlock(candidate, now),
      'resetUsePlanUnknown',
      String(plan),
    )
  }
})

test('scoped or stale data is rejected while an independent fresh window still qualifies', () => {
  const scoped: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'weekly', scope: 'Spark', usedPercent: 95, resetsAt: 2000 },
    ],
    resetCredits: [{ id: 'c', expiresAt: 3000 }],
  }
  assert.equal(resetActionBlock(scoped, now), 'resetUseRefresh')
  assert.equal(
    resetActionBlock({ ...usage(95), stale: true }, now),
    'resetUseRefresh',
  )
  assert.equal(
    resetActionBlock({ ...usage(95), refreshFailed: true }, now),
    'resetUseRefresh',
  )
  assert.equal(
    resetActionBlock({ ...usage(95), staleAt: now }, now),
    'resetUseRefresh',
  )

  const freshWeeklyStaleSession: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'weekly', usedPercent: 85, resetsAt: now + 5 * DAY },
      { kind: 'session', usedPercent: 100, resetsAt: now - 1 },
    ],
    resetCredits: [{ id: 'c', expiresAt: now + 20 * DAY }],
  }
  assert.equal(resetActionBlock(freshWeeklyStaleSession, now), undefined)
  const staleWeeklyFreshSession: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'weekly', usedPercent: 40, resetsAt: now - 1 },
      { kind: 'session', usedPercent: 100, resetsAt: now + 60_000 },
    ],
    resetCredits: [{ id: 'c', expiresAt: now + 2 * DAY }],
  }
  assert.equal(resetActionBlock(staleWeeklyFreshSession, now), undefined)
})

test('confirmation helpers filter coverage, choose plan warnings, and map no-op copy', () => {
  assert.deepEqual(
    resetConfirmationPercents({
      planGroup: 'plusBusiness',
      weeklyUsedPercent: 85,
      sessionUsedPercent: 40,
      monthlyUsedPercent: 99,
    }),
    [
      { labelKey: 'usageWeekly', usedPercent: 85 },
      { labelKey: 'usageSession', usedPercent: 40 },
    ],
  )
  assert.deepEqual(
    resetConfirmationPercents({
      planGroup: 'pro',
      weeklyUsedPercent: 85,
      sessionUsedPercent: 100,
    }),
    [{ labelKey: 'usageWeekly', usedPercent: 85 }],
  )
  assert.deepEqual(
    resetConfirmationPercents({
      planGroup: 'go',
      weeklyUsedPercent: 95,
      sessionUsedPercent: 100,
      monthlyUsedPercent: 82,
    }),
    [{ labelKey: 'usageMonthly', usedPercent: 82 }],
  )
  assert.deepEqual(
    resetConfirmationPercents({
      planGroup: 'plusBusiness',
      weeklyUsedPercent: NaN,
      sessionUsedPercent: 100,
    }),
    [{ labelKey: 'usageSession', usedPercent: 100 }],
  )
  assert.equal(
    resetConfirmationWarningKey({ planGroup: 'plusBusiness' }),
    'resetUseWarning',
  )
  assert.equal(
    resetConfirmationWarningKey({ planGroup: 'pro' }),
    'resetUseWarningPro',
  )
  assert.equal(
    resetConfirmationWarningKey({ planGroup: 'go' }),
    'resetUseWarningGo',
  )
  assert.equal(
    resetConsumeMessageKey({ outcome: 'nothing_to_reset' }),
    'resetUseNoop',
  )
  assert.equal(resetConsumeMessageKey({ outcome: 'reset' }), 'resetUseSuccess')
  assert.equal(resetConsumeMessageKey({ ok: true }), 'resetUseSuccess')
  assert.equal(resetConsumeMessageKey(undefined), 'resetUseUnconfirmed')
  assert.equal(
    resetConsumeMessageKey({ outcome: 'unknown' }),
    'resetUseUnconfirmed',
  )

  for (const key of [
    'resetUseGuard',
    'resetUseGuardPro',
    'resetUseGuardGo',
    'resetUsePlanUnknown',
    'resetUseWarning',
    'resetUseWarningPro',
    'resetUseWarningGo',
    'resetUseNoop',
  ] as const) {
    assert.ok(en[key].length > 0, `en.${key}`)
    assert.ok(zh[key].length > 0, `zh.${key}`)
  }
})
