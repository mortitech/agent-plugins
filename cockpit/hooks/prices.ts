import type { ModelUsage, TurnUsage } from 'claude-code'
import type { CacheFigures, TokenTotals } from '../types'

// First-party global API list prices in USD per million tokens, checked 2026-12-14.
// https://platform.claude.com/docs/en/about-claude/pricing
const RATES = {
  'opus-5-5': { input: 4, read: 0.20, output: 20 },
  'sonnet-5-5': { input: 2, read: 0.10, output: 10 },
} as const
type Usage = ModelUsage & Partial<Pick<TurnUsage, 'ephemeral_5m_input_tokens' | 'ephemeral_1h_input_tokens'>>
type Tier = CacheFigures['ttl']

function rates(model: string) {
  const name = /^(?:claude-)?((?:opus|sonnet)-5-5)(?:-\d{8})?(?:\[(?:1m|200k)\])?$/i.exec(model)?.[1]?.toLowerCase()
  return name === 'opus-5-5' || name === 'sonnet-5-5' ? RATES[name] : undefined
}

export const usageTotals = (u: ModelUsage): TokenTotals => ({
  input: u.input_tokens, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, output: u.output_tokens,
})

export function writeTokens(u: Usage, tier?: Tier) {
  if (u.ephemeral_5m_input_tokens !== undefined && u.ephemeral_1h_input_tokens !== undefined) {
    return { write5m: u.cache_creation_input_tokens - u.ephemeral_1h_input_tokens, write1h: u.ephemeral_1h_input_tokens }
  }
  if (tier === undefined && u.cache_creation_input_tokens !== 0) return undefined
  return tier === '1h' ? { write5m: 0, write1h: u.cache_creation_input_tokens }
    : { write5m: u.cache_creation_input_tokens, write1h: 0 }
}

export function requestUsd(model: string, u: Usage, tier?: Tier) {
  const rate = rates(model)
  const writes = writeTokens(u, tier)
  if (!rate || !writes) return undefined
  return (u.input_tokens * rate.input + u.cache_read_input_tokens * rate.read + u.output_tokens * rate.output
    + rate.input * (writes.write5m * 1.25 + writes.write1h * 2)) / 1e6
}

export function writePremium(model: string, u: Usage, tier?: Tier, limit = u.cache_creation_input_tokens) {
  const rate = rates(model)
  const writes = writeTokens(u, tier)
  if (!rate || !writes) return undefined
  // The split gives counts without positions. Use the lower write rate first for the affected prefix.
  const write5m = Math.min(writes.write5m, limit)
  const write1h = Math.min(writes.write1h, limit - write5m)
  return (write5m * (1.25 * rate.input - rate.read) + write1h * (2 * rate.input - rate.read)) / 1e6
}

export function readSaving(model: string, tokens: number, tier?: Tier) {
  const rate = rates(model)
  return rate && tier ? tokens * ((tier === '1h' ? 2 : 1.25) * rate.input - rate.read) / 1e6 : undefined
}

export const estimatedUsd = (usd: number) => `${usd < 0 ? '-' : ''}$${Math.abs(usd).toFixed(2)}`
