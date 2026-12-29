import assert from 'node:assert/strict'
import test from 'node:test'

import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { formatProviderUsage } from '../src/renderer/src/features/settings/lib/providerUsageFormat'

test('formatProviderUsage formats WorkBuddy credits and expiry in both en and zh-CN with live switching', () => {
  const usage = {
    fetchedAt: Date.now(),
    status: 'ok' as const,
    remaining: 1234.5,
    limit: 2000,
    used: 765.5,
    unit: 'credits',
    resetsAt: Date.parse('2027-01-31T00:00:00.000Z'),
    accountLabel: 'Alice',
    notes: ['Pro 积分包: 1234.50/2000.00']
  }

  setUiLanguage('en')
  const enFormatted = formatProviderUsage(usage)
  assert.ok(enFormatted)
  assert.equal(enFormatted.balanceLabel, 'Credits: 1,234.5 / 2,000')
  assert.match(enFormatted.expiryLabel ?? '', /Expires .*2027/)
  assert.equal(enFormatted.chipColor, 'default')
  assert.deepEqual(enFormatted.tooltipLines, ['Account: Alice', 'Pro 积分包: 1234.50/2000.00'])

  setUiLanguage('zh-CN')
  const zhFormatted = formatProviderUsage(usage)
  assert.ok(zhFormatted)
  assert.equal(zhFormatted.balanceLabel, '积分余额：1,234.5 / 2,000')
  assert.match(zhFormatted.expiryLabel ?? '', /最近到期：.*2027/)
  assert.equal(zhFormatted.chipColor, 'default')
  assert.deepEqual(zhFormatted.tooltipLines, ['账号：Alice', 'Pro 积分包: 1234.50/2000.00'])

  const exhausted = formatProviderUsage({
    fetchedAt: Date.now(),
    status: 'exhausted',
    remaining: 0,
    limit: 100,
    unit: 'credits'
  })
  assert.equal(exhausted?.balanceLabel, '积分已用尽')
  assert.equal(exhausted?.chipColor, 'error')

  setUiLanguage('en')
  const exhaustedEn = formatProviderUsage({
    fetchedAt: Date.now(),
    status: 'exhausted',
    remaining: 0,
    limit: 100,
    unit: 'credits'
  })
  assert.equal(exhaustedEn?.balanceLabel, 'Credits exhausted')
  assert.equal(exhaustedEn?.chipColor, 'error')
})

test('formatProviderUsage collapses duplicate notes and caps long tooltip lists', () => {
  setUiLanguage('zh-CN')
  const collapsed = formatProviderUsage({
    fetchedAt: Date.now(),
    status: 'ok',
    remaining: 2000,
    limit: 2000,
    unit: 'credits',
    accountLabel: '测试账号',
    notes: [
      '体验包: 500 / 500',
      '裂变包: 100 / 100',
      '裂变包: 100 / 100',
      '裂变包: 100 / 100'
    ]
  })
  assert.ok(collapsed)
  assert.equal(collapsed.accountLine, '账号：测试账号')
  assert.deepEqual(collapsed.detailLines, ['体验包: 500 / 500', '裂变包: 100 / 100 (×3)'])

  const manyDistinct = formatProviderUsage({
    fetchedAt: Date.now(),
    status: 'ok',
    remaining: 800,
    limit: 800,
    unit: 'credits',
    notes: Array.from({ length: 8 }, (_, index) => `资源包 ${index + 1}: 100 / 100`)
  })
  assert.ok(manyDistinct)
  assert.equal(manyDistinct.detailLines.length, 7)
  assert.equal(manyDistinct.detailLines[6], '另有 2 个资源包')

  setUiLanguage('en')
  const manyDistinctEn = formatProviderUsage({
    fetchedAt: Date.now(),
    status: 'ok',
    remaining: 800,
    limit: 800,
    unit: 'credits',
    notes: Array.from({ length: 8 }, (_, index) => `Package ${index + 1}: 100 / 100`)
  })
  assert.equal(manyDistinctEn?.detailLines[6], '+2 more packages')
})
