export type Reading = { tokens: number; window: number; percent: number }

// The token count where auto-compact runs.
export type Compact = { threshold: number }

export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

// A money total in US dollars. `hasUnknown` is set when part of it has no known price.
export type Spent = { usd: number; hasUnknown: boolean }

// One OpenRouter model. The prices are US dollars per token. `read` and `write` are the cache prices.
export type Price = {
  id: string
  slug: string
  prompt: number
  completion: number
  read?: number
  write?: number
}

// The token counts of one model response, as the engine reports them.
export type StepUsage = {
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

declare module 'claude-code' {
  interface PluginState {
    taximeter: {
      readings: Reading[]
      limits: Limit[]
      // The engine's cost estimate of the session. Null before the first one.
      cost: Spent | null
      // True when ANTHROPIC_BASE_URL points at OpenRouter. Then `spent` replaces `cost`.
      isOpenRouter: boolean
      // The OpenRouter price table. Empty until the first fetch works.
      prices: Price[]
      // The OpenRouter total of the session, from the tokens of each step.
      spent: Spent
      // Steps that came before the price table. They get a price when the table arrives.
      pending: StepUsage[]
      // The auto-compact point of the session in tokens. Null when auto-compact is off or unknown.
      compact: Compact | null
    }
  }
}
