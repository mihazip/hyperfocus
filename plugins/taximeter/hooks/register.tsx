// Taximeter: the session cost, the context forecast and the account limits on one line above the prompt.
//
// The forecast part is a fork of Token Weather from anthropics/claude-code-playground
// (Copyright 2026 Anthropic PBC, Apache-2.0). The cost, the limits and the atoms are new.
//
// session.start: take a first reading, so the band shows before the first turn.
//   On OpenRouter it also fetches the price table, in a timer, so the hook stays short.
// session.measure: the engine pushes the context fill, the rate-limit windows and its cost.
// turn.step: on OpenRouter, price the tokens of each response from the price table.
// ui.render (AbovePrompt): draw one line from the atoms.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Compact, Limit, Price, Reading, Spent, StepUsage } from '../types'

const MODELS_URL = 'https://openrouter.ai/api/v1/models'
const FETCH_TIMEOUT_MS = 15_000
// The most steps that wait for the price table. The oldest steps drop first.
const PENDING_MAX = 200
const HISTORY = 12
const BARS = '▁▂▃▄▅▆▇█'
// Windows Terminal 'Ubuntu' scheme, the same as the other hyperfocus mods; change here for another palette.
const THEME = {
  fg: '#EEEEEC',
  dim: '#D0CFCC',
  accent: '#E9AD0C',
  info: '#33C7DE',
  blue: '#2A7BDE',
  magenta: '#C061CB',
  red: '#F66151',
  green: '#26A269',
} as const
// Forecast bands, by percent of the context window used. The icons are single-width text symbols, not emoji.
const FORECAST = [
  { upTo: 25, icon: '☀', word: 'Clear', color: THEME.accent },
  { upTo: 50, icon: '☁', word: 'Cloudy', color: THEME.info },
  { upTo: 75, icon: '☂', word: 'Showers', color: THEME.blue },
  { upTo: 90, icon: '☇', word: 'Storm', color: THEME.magenta },
  { upTo: Infinity, icon: '↯', word: 'Compact soon', color: THEME.red },
] as const
// The limit windows the engine reports, in the order of the line. An unknown kind shows under its own name.
const LABELS: Record<string, string> = { five_hour: '5h', seven_day: 'week', spend_limit: 'spend' }
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
// Below these widths the line drops the reset times, then the chart.
const WIDE = 110
const MEDIUM = 80

export type Part = { text: string; color: string; isBold?: boolean }

// What the line shows as the cost. An estimate always, never the bill.
export type Cost = { usd: number; isEstimate: boolean; hasUnknown: boolean }

const readings = atom({ plugin: 'taximeter', key: 'readings' } as const, [] as Reading[])
const limits = atom({ plugin: 'taximeter', key: 'limits' } as const, [] as Limit[])
const cost = atom({ plugin: 'taximeter', key: 'cost' } as const, null as Spent | null)
const isOpenRouter = atom({ plugin: 'taximeter', key: 'isOpenRouter' } as const, false)
const prices = atom({ plugin: 'taximeter', key: 'prices' } as const, [] as Price[])
const spent = atom({ plugin: 'taximeter', key: 'spent' } as const, { usd: 0, hasUnknown: false } as Spent)
const pending = atom({ plugin: 'taximeter', key: 'pending' } as const, [] as StepUsage[])
const compact = atom({ plugin: 'taximeter', key: 'compact' } as const, null as Compact | null)

// True while a price fetch runs, so two steps do not start two fetches.
let isLoading = false

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await takeFirstReading($)

    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context')) {
      await update($, readings, list => addReading(list, e.context))
      await learnCompact($)
    }
    await update($, limits, () => e.rateLimits.map(toLimit))
    const engineCost = e.cost
    if (engineCost !== undefined) {
      await update($, cost, () => toSpent(engineCost))
    }

    return next(e)
  })

  // A streaming hook. It passes the response on unchanged and never throws.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    try {
      await recordStep($, result.usage)
    } catch {
      // The cost is a side note. A failure here must not touch the turn.
    }

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, readings)
    const windows = await read($, limits)
    const shown = (await read($, isOpenRouter)) ? await read($, spent) : await read($, cost)
    const total = toCost(shown)
    const point = (await read($, compact))?.threshold

    if (e.props.hasSurvey || (list.length === 0 && windows.length === 0 && total === undefined)) {
      return next(e)
    }

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="row" paddingX={1}>
        {line(list, windows, e.props.bodyColumns ?? 80, total, point).map((part, index) => (
          <Text key={String(index)} color={part.color} bold={part.isBold === true}>
            {part.text}
          </Text>
        ))}
      </Box>
    )
  })
}

// A reload or /clear runs session.start again. An empty window starts the history and the OpenRouter total over.
async function takeFirstReading($: EngineInterface): Promise<void> {
  try {
    const usage = await $.session.usage()
    const isEmpty = !usage.context.tokens
    await update($, readings, list => addReading(isEmpty ? [] : list, usage.context))
    await update($, limits, () => usage.rateLimits.map(toLimit))
    const engineCost = usage.cost
    if (engineCost !== undefined) {
      await update($, cost, () => toSpent(engineCost))
    }
    if (isEmpty) {
      await update($, spent, () => ({ usd: 0, hasUnknown: false }))
      await update($, pending, () => [])
    }
  } catch {
    // No reading now. The first session.measure brings one.
  }
  await learnCompact($)
  await detectOpenRouter($)
}

// The auto-compact point. 'summary' estimates locally and sends no request. A failure keeps the old value.
async function learnCompact($: EngineInterface): Promise<void> {
  try {
    const usage = await $.session.usage({ breakdown: 'summary' })
    const breakdown = usage.context.breakdown
    if (breakdown === undefined) {
      return
    }
    const threshold = breakdown.autoCompactThreshold
    const isKnown = breakdown.isAutoCompactEnabled && typeof threshold === 'number' && threshold > 0
    await update($, compact, () => (isKnown ? { threshold } : null))
  } catch {
    // Keep the old value. The next reading tries again.
  }
}

// On OpenRouter the engine does not know the prices, so the mod prices the tokens itself.
async function detectOpenRouter($: EngineInterface): Promise<void> {
  try {
    const base = (await $.env.get('ANTHROPIC_BASE_URL')) ?? ''
    const isRouter = base.includes('openrouter.ai')
    await update($, isOpenRouter, () => isRouter)
    if (isRouter) {
      $.clock.after(0, () => void loadPrices($))
    }
  } catch {
    // Keep the old value. The next session.start tries again.
  }
}

// Fetch the price table. It runs in a timer, not in a hook, so the hook budget is not at risk.
async function loadPrices($: EngineInterface): Promise<void> {
  if (isLoading) {
    return
  }
  isLoading = true
  try {
    const response = await $.http.fetch(MODELS_URL, { timeoutMs: FETCH_TIMEOUT_MS })
    const table = response.ok ? parsePrices(JSON.parse(response.text)) : []
    if (table.length === 0) {
      return
    }
    await update($, prices, () => table)
    await settlePending($, table)
  } catch {
    // No table now. The next session.start or step tries again.
  } finally {
    isLoading = false
  }
}

// Price the steps that came before the table.
async function settlePending($: EngineInterface, table: readonly Price[]): Promise<void> {
  const waiting = await read($, pending)
  if (waiting.length === 0) {
    return
  }
  await update($, pending, () => [])
  await update($, spent, total => addSteps(total, table, waiting))
}

async function recordStep($: EngineInterface, usage: StepUsage | null): Promise<void> {
  if (usage === null || !(await read($, isOpenRouter))) {
    return
  }
  const table = await read($, prices)
  if (table.length === 0) {
    await update($, pending, list => [...list, usage].slice(-PENDING_MAX))
    $.clock.after(0, () => void loadPrices($))

    return
  }
  await update($, spent, total => addSteps(total, table, [usage]))
}

function toSpent(value: { usd: number; hasUnknownPrice?: true }): Spent {
  return { usd: value.usd, hasUnknown: value.hasUnknownPrice === true }
}

function toCost(value: Spent | null): Cost | undefined {
  if (value === null || (value.usd <= 0 && !value.hasUnknown)) {
    return undefined
  }

  return { usd: value.usd, isEstimate: true, hasUnknown: value.hasUnknown }
}

// The price table from the body of /api/v1/models. A model with no usable price is skipped.
// A negative price (the router models) means a price that varies, so it is skipped too.
export function parsePrices(body: unknown): Price[] {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) {
    return []
  }
  const table: Price[] = []
  for (const item of data) {
    const pricing = item?.pricing
    const prompt = perToken(pricing?.prompt)
    const completion = perToken(pricing?.completion)
    if (typeof item?.id !== 'string' || prompt === undefined || completion === undefined) {
      continue
    }
    const price: Price = { id: item.id, slug: typeof item.canonical_slug === 'string' ? item.canonical_slug : item.id, prompt, completion }
    const cacheRead = perToken(pricing?.input_cache_read)
    const cacheWrite = perToken(pricing?.input_cache_write)
    if (cacheRead !== undefined) price.read = cacheRead
    if (cacheWrite !== undefined) price.write = cacheWrite
    table.push(price)
  }

  return table
}

function perToken(value: unknown): number | undefined {
  const n = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN

  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// Find the price of a reported model id. Try the exact id, the id without a `:suffix`,
// the canonical slug, then the one model whose name after the `/` is the same.
export function priceFor(table: readonly Price[], model: string): Price | undefined {
  const bare = model.split(':')[0] ?? model
  const exact = table.find(price => price.id === model) ?? table.find(price => price.id === bare)
  if (exact !== undefined) {
    return exact
  }
  const bySlug = table.find(price => price.slug === model || price.slug === bare)
  if (bySlug !== undefined) {
    return bySlug
  }
  const name = afterSlash(bare)
  const matches = table.filter(price => afterSlash(price.id) === name || afterSlash(price.slug) === name)

  return matches.length === 1 ? matches[0] : undefined
}

function afterSlash(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1)
}

// The cost of one response: tokens times the price per token. A cache token with no
// cache price counts at the prompt price. A model with no price is not priced.
export function stepCost(table: readonly Price[], usage: StepUsage): { usd: number; isPriced: boolean } {
  const price = priceFor(table, usage.model)
  if (price === undefined) {
    return { usd: 0, isPriced: false }
  }
  const usd =
    usage.input_tokens * price.prompt +
    usage.output_tokens * price.completion +
    (usage.cache_read_input_tokens ?? 0) * (price.read ?? price.prompt) +
    (usage.cache_creation_input_tokens ?? 0) * (price.write ?? price.prompt)

  return { usd, isPriced: true }
}

export function addSteps(total: Spent, table: readonly Price[], steps: readonly StepUsage[]): Spent {
  let usd = total.usd
  let hasUnknown = total.hasUnknown
  for (const step of steps) {
    const priced = stepCost(table, step)
    usd += priced.usd
    hasUnknown = hasUnknown || !priced.isPriced
  }

  return { usd, hasUnknown }
}

// US dollars for the line. Two decimals from 1 cent up, whole dollars from 100.
// A tiny value keeps two significant digits, so 0.0031 does not show as 0.00.
export function money(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd >= 100) return `$${Math.round(usd)}`
  if (usd >= 0.01) return `$${usd.toFixed(2)}`
  const decimals = Math.min(10, 1 - Math.floor(Math.log10(usd)))

  return `$${usd.toFixed(decimals)}`
}

function toLimit(limit: Limit): Limit {
  return limit.resetsAt === undefined
    ? { kind: limit.kind, percentUsed: limit.percentUsed }
    : { kind: limit.kind, percentUsed: limit.percentUsed, resetsAt: limit.resetsAt }
}

// Readings stay oldest first. The 0 reading from before the first response goes away when a real one arrives.
export function addReading(
  list: readonly Reading[],
  context: { tokens?: number; window: number; percent?: number },
): Reading[] {
  if (!context.window) {
    return [...list]
  }
  const tokens = context.tokens ?? 0
  const percent = Math.round(context.percent ?? (tokens / context.window) * 100)
  const kept = list.filter(reading => reading.tokens > 0)
  const last = kept[kept.length - 1]
  if (last !== undefined && last.tokens === tokens && last.window === context.window) {
    return kept
  }

  return [...kept, { tokens, window: context.window, percent }].slice(-HISTORY)
}

// The whole band as colored parts: cost, forecast, limits, then the chart of the last turns.
export function line(
  list: readonly Reading[],
  windows: readonly Limit[],
  columns: number,
  total?: Cost,
  threshold?: number,
): Part[] {
  const parts: Part[] = []
  const now = list[list.length - 1]
  // With an auto-compact point the percent is of that point. Else it is of the full window.
  const scale = threshold !== undefined && threshold > 0 ? threshold : undefined
  const percent = now === undefined ? 0 : scale === undefined ? now.percent : Math.round((now.tokens / scale) * 100)
  const color = now === undefined ? THEME.dim : forecastFor(percent).color

  if (total !== undefined) {
    parts.push({ text: `${total.isEstimate ? '≈' : ''}${money(total.usd)}`, color: THEME.accent, isBold: true })
    if (total.hasUnknown) {
      parts.push({ text: '?', color: THEME.dim })
    }
  }

  if (now !== undefined) {
    if (parts.length > 0) {
      parts.push({ text: '  │  ', color: THEME.dim })
    }
    const forecast = forecastFor(percent)
    parts.push({ text: `${forecast.icon}  ${forecast.word}`, color, isBold: true })
    parts.push({ text: `  ${percent}% ${scale === undefined ? 'of context' : 'to compact'}`, color: THEME.fg })
    parts.push({ text: `  ${short(now.tokens)} / ${short(scale ?? now.window)}`, color: THEME.dim })
  }

  for (const limit of sortLimits(windows)) {
    parts.push({ text: parts.length === 0 ? '' : '  │  ', color: THEME.dim })
    parts.push({ text: `${LABELS[limit.kind] ?? limit.kind.replaceAll('_', ' ')} `, color: THEME.dim })
    parts.push({ text: `${Math.round(limit.percentUsed)}%`, color: limitColor(limit.percentUsed), isBold: true })
    const reset = columns >= WIDE ? resetWord(limit) : ''
    if (reset !== '') {
      parts.push({ text: ` ↻ ${reset}`, color: THEME.dim })
    }
  }

  if (columns >= MEDIUM && list.length > 0) {
    parts.push({ text: '  │  ', color: THEME.dim })
    parts.push({ text: chart(list), color })
    const trend = trendWord(list)
    if (trend !== '') {
      parts.push({ text: `  ${trend}`, color: THEME.dim })
    }
  }

  return parts
}

function forecastFor(percent: number): (typeof FORECAST)[number] {
  return FORECAST.find(band => percent < band.upTo) ?? FORECAST[4]
}

function sortLimits(windows: readonly Limit[]): Limit[] {
  const order = Object.keys(LABELS)
  const rank = (kind: string): number => (order.includes(kind) ? order.indexOf(kind) : order.length)

  return [...windows].sort((a, b) => rank(a.kind) - rank(b.kind))
}

function limitColor(percent: number): string {
  if (percent >= 80) return THEME.red
  if (percent >= 50) return THEME.accent

  return THEME.green
}

// The local time of the reset: the clock time when it is within a day, the weekday when it is later.
export function resetWord(limit: Limit, nowMs: number = Date.now()): string {
  if (limit.resetsAt === undefined) {
    return ''
  }
  const at = new Date(limit.resetsAt)
  const ms = at.getTime()
  if (Number.isNaN(ms) || ms <= nowMs) {
    return ''
  }
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`

  return ms - nowMs < 24 * 3_600_000 ? clock : `${DAYS[at.getDay()]} ${clock}`
}

// Bars scale to the fullest reading shown, so growth shows at any fill level.
function chart(list: readonly Reading[]): string {
  const top = Math.max(...list.map(reading => reading.tokens), 1)

  return list
    .map(reading => BARS[Math.min(BARS.length - 1, Math.floor((reading.tokens / top) * (BARS.length - 1)))])
    .join('')
}

function trendWord(list: readonly Reading[]): string {
  const last = list[list.length - 1]
  const previous = list[list.length - 2]
  if (last === undefined || previous === undefined) {
    return ''
  }
  const delta = last.tokens - previous.tokens
  if (delta > 0) return `▲ +${short(delta)}`
  if (delta < 0) return `▼ ${short(-delta)}`

  return 'steady'
}

export function short(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`

  return String(n)
}
