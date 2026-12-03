import { expect, test } from 'claude-code/testing'

import { addReading, addSteps, line, money, parsePrices, priceFor, resetWord, short, stepCost } from '../hooks/register'

const text = (parts: { text: string }[]): string => parts.map(part => part.text).join('')

test('the line shows the forecast, the limits in order and the chart', () => {
  const readings = [
    { tokens: 36_000, window: 200_000, percent: 18 },
    { tokens: 134_400, window: 200_000, percent: 67 },
  ]
  const limits = [
    { kind: 'seven_day', percentUsed: 41.2 },
    { kind: 'spend_limit', percentUsed: 85 },
    { kind: 'five_hour', percentUsed: 23.5 },
  ]
  const shown = text(line(readings, limits, 90))

  expect(shown).toContain('☂  Showers  67% of context  134.4k / 200k')
  expect(shown).toContain('5h 24%  │  week 41%  │  spend 85%')
  expect(shown).toContain('▂█  ▲ +98.4k')
})

test('a narrow band drops the chart and keeps the limits', () => {
  const shown = text(
    line([{ tokens: 10_000, window: 1_000_000, percent: 1 }], [{ kind: 'five_hour', percentUsed: 7 }], 60),
  )

  expect(shown).toBe('☀  Clear  1% of context  10k / 1M  │  5h 7%')
})

test('limits show alone before the first context reading', () => {
  expect(text(line([], [{ kind: 'five_hour', percentUsed: 3 }], 60))).toBe('5h 3%')
})

test('a wide band adds the reset time', () => {
  const soon = new Date(Date.now() + 2 * 3_600_000).toISOString()
  const shown = text(line([], [{ kind: 'five_hour', percentUsed: 3, resetsAt: soon }], 140))

  expect(shown).toMatch(/^5h 3% ↻ \d\d:\d\d$/)
})

test('a reset later than a day shows the weekday, a past one shows nothing', () => {
  const now = Date.parse('2026-11-12T10:00:00Z')

  expect(resetWord({ kind: 'seven_day', percentUsed: 1, resetsAt: '2026-11-15T10:00:00Z' }, now)).toMatch(
    /^(Sat|Sun|Mon) \d\d:\d\d$/,
  )
  expect(resetWord({ kind: 'seven_day', percentUsed: 1, resetsAt: '2026-11-11T10:00:00Z' }, now)).toBe('')
  expect(resetWord({ kind: 'seven_day', percentUsed: 1 }, now)).toBe('')
})

test('readings drop the zero start, skip repeats and keep the last 12', () => {
  let list = addReading([], { window: 200_000 })
  expect(list).toEqual([{ tokens: 0, window: 200_000, percent: 0 }])

  list = addReading(list, { tokens: 50_000, window: 200_000, percent: 25 })
  expect(list).toEqual([{ tokens: 50_000, window: 200_000, percent: 25 }])
  expect(addReading(list, { tokens: 50_000, window: 200_000, percent: 25 })).toHaveLength(1)

  for (let turn = 1; turn <= 20; turn += 1) {
    list = addReading(list, { tokens: 50_000 + turn, window: 200_000 })
  }
  expect(list).toHaveLength(12)
  expect(list[11]?.tokens).toBe(50_020)
})

test('short numbers', () => {
  expect(short(999)).toBe('999')
  expect(short(134_400)).toBe('134.4k')
  expect(short(1_000_000)).toBe('1M')
})

test('money: tiny, small, normal and large amounts', () => {
  expect(money(0)).toBe('$0.00')
  expect(money(0.0031)).toBe('$0.0031')
  expect(money(0.00049)).toBe('$0.00049')
  expect(money(0.0099)).toBe('$0.0099')
  expect(money(0.01)).toBe('$0.01')
  expect(money(0.42)).toBe('$0.42')
  expect(money(1)).toBe('$1.00')
  expect(money(12.345)).toBe('$12.35')
  expect(money(99.99)).toBe('$99.99')
  expect(money(100)).toBe('$100')
  expect(money(1234.56)).toBe('$1235')
})

test('the cost is the first part of the line', () => {
  const readings = [{ tokens: 10_000, window: 200_000, percent: 5 }]
  const shown = text(line(readings, [{ kind: 'five_hour', percentUsed: 7 }], 60, { usd: 0.42, isEstimate: true, hasUnknown: false }))

  expect(shown).toBe('≈$0.42  │  ☀  Clear  5% of context  10k / 200k  │  5h 7%')
})

test('an unknown price adds a ? after the amount, and the cost can stand alone', () => {
  expect(text(line([], [], 60, { usd: 0.0031, isEstimate: true, hasUnknown: true }))).toBe('≈$0.0031?')
  expect(text(line([], [], 60, { usd: 2, isEstimate: false, hasUnknown: false }))).toBe('$2.00')
})

const table = [
  { id: 'anthropic/claude-sonnet-4.5', slug: 'anthropic/claude-4.5-sonnet-20250929', prompt: 3e-6, completion: 15e-6, read: 3e-7, write: 3.75e-6 },
  { id: 'moonshotai/kimi-k2', slug: 'moonshotai/kimi-k2-0905', prompt: 1e-6, completion: 2e-6 },
  { id: 'meta/llama-3', slug: 'meta/llama-3', prompt: 1e-7, completion: 1e-7 },
  { id: 'other/llama-3', slug: 'other/llama-3', prompt: 2e-7, completion: 2e-7 },
]

test('priceFor finds a model by id, suffix, slug or name after the slash', () => {
  expect(priceFor(table, 'moonshotai/kimi-k2')?.id).toBe('moonshotai/kimi-k2')
  expect(priceFor(table, 'moonshotai/kimi-k2:nitro')?.id).toBe('moonshotai/kimi-k2')
  expect(priceFor(table, 'moonshotai/kimi-k2-0905')?.id).toBe('moonshotai/kimi-k2')
  expect(priceFor(table, 'anthropic/claude-4.5-sonnet-20250929:floor')?.id).toBe('anthropic/claude-sonnet-4.5')
  expect(priceFor(table, 'kimi-k2')?.id).toBe('moonshotai/kimi-k2')
})

test('priceFor returns nothing for an unknown or an ambiguous model', () => {
  expect(priceFor(table, 'acme/unknown')).toBeUndefined()
  expect(priceFor(table, 'llama-3')).toBeUndefined()
})

test('stepCost adds input, output and cache tokens, with the prompt price as the cache fallback', () => {
  const sonnet = stepCost(table, {
    model: 'anthropic/claude-sonnet-4.5',
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_input_tokens: 10_000,
    cache_creation_input_tokens: 2000,
  })

  expect(sonnet.isPriced).toBe(true)
  expect(Number(sonnet.usd.toFixed(9))).toBe(Number((1000 * 3e-6 + 100 * 15e-6 + 10_000 * 3e-7 + 2000 * 3.75e-6).toFixed(9)))

  const kimi = stepCost(table, { model: 'moonshotai/kimi-k2', input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500 })
  expect(Number(kimi.usd.toFixed(9))).toBe(Number((1000 * 1e-6 + 100 * 2e-6 + 500 * 1e-6).toFixed(9)))
  expect(stepCost(table, { model: 'acme/unknown', input_tokens: 5, output_tokens: 5 })).toEqual({ usd: 0, isPriced: false })
})

test('addSteps sums the steps and flags an unpriced model', () => {
  const total = addSteps({ usd: 1, hasUnknown: false }, table, [
    { model: 'moonshotai/kimi-k2', input_tokens: 1_000_000, output_tokens: 0 },
    { model: 'acme/unknown', input_tokens: 10, output_tokens: 10 },
  ])

  expect(Number(total.usd.toFixed(9))).toBe(Number((2).toFixed(9)))
  expect(total.hasUnknown).toBe(true)
})

test('parsePrices reads the OpenRouter body and skips bad or variable prices', () => {
  const body = {
    data: [
      { id: 'a/b', canonical_slug: 'a/b-2025', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' } },
      { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
      { id: 'c/d', pricing: { prompt: '0.000001' } },
      { id: 'e/f', pricing: { prompt: '0', completion: '0' } },
    ],
  }

  expect(parsePrices(body)).toEqual([
    { id: 'a/b', slug: 'a/b-2025', prompt: 3e-6, completion: 15e-6, read: 3e-7 },
    { id: 'e/f', slug: 'e/f', prompt: 0, completion: 0 },
  ])
  expect(parsePrices(null)).toEqual([])
  expect(parsePrices({ data: 'x' })).toEqual([])
})

test('with an auto-compact point the percent and the tokens are of that point', () => {
  const readings = [{ tokens: 124_700, window: 1_000_000, percent: 12 }]

  expect(text(line(readings, [], 60, undefined, 167_000))).toBe('☇  Storm  75% to compact  124.7k / 167k')
  expect(text(line(readings, [], 60))).toBe('☀  Clear  12% of context  124.7k / 1M')
})

test('past the auto-compact point the forecast stays at Compact soon and the percent is real', () => {
  const readings = [{ tokens: 200_000, window: 1_000_000, percent: 20 }]
  const parts = line(readings, [], 60, undefined, 160_000)

  expect(text(parts)).toBe('↯  Compact soon  125% to compact  200k / 160k')
  expect(parts[0]?.text).toContain('Compact soon')
})
