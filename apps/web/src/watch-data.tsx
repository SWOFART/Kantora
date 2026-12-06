import { AtSign, Newspaper, Wallet } from 'lucide-react'
import type { WorkerLoopName, WorkerLoopScheduleRead } from '../../../packages/contracts/src/worker-schedule.mts'
export const groups = {
  wallets: {title: 'Watched wallets', caption: 'Transfers and DEX swaps', kind: 'wallet', icon: Wallet},
  x: {title: 'X accounts', caption: 'Posts from tracked accounts', kind: 'x_profile', icon: AtSign},
  news: {title: 'News', caption: 'Market news and protocol updates', kind: 'official_feed', icon: Newspaper},
}
export type Group = keyof typeof groups
export const groupKeys = Object.keys(groups) as Group[]
const utc = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC'})
export const date = (value: string) => utc.format(new Date(value)) + ' UTC'
export type SourceHealth = {sourceId: string; freshness: string; lastErrorMessage?: string; searchWindowGap?: boolean}
export type AttributionLink = {
  id: string
  xSourceId: string
  walletSourceId: string
  verificationStatus: string
  provenance: { kind: string; source: string; recordedAt: string; evidenceUrl?: string }
}
export type Health = {
  status?: string
  worker: {
    running?: boolean
    paused?: boolean
    lastSuccessfulCycleAt?: string | null
    lastCycleStartedAt?: string | null
    pollIntervalMs?: number
    loops?: Partial<Record<WorkerLoopName, WorkerLoopScheduleRead>>
    modules?: {
      research?: {state: string; lastTickAt?: string; details?: {xTimelineConfigured?: boolean; supportedPoolsCount?: number; x402Ready?: boolean}}
      treasury?: {state: string; lastTickAt?: string}
      trader?: {
        state: string
        lastTickAt?: string
        details?: {
          tradingConfigured?: boolean
          recordedDecisions?: number
          accountId?: string | null
          executionVenues?: string[]
        }
      }
    }
  }
  ingestion?: {summary: {total: number; healthy: number; stale: number; degraded: number}}
}
export function SystemStatusStrip({health}: {health?: Health}) {
  if (!health) return null
  const workerState = health.worker.paused ? 'Worker paused' : health.worker.running ? 'Worker running' : 'Worker stopped'
  const lastCycle = health.worker.lastSuccessfulCycleAt ? `Last cycle ${date(health.worker.lastSuccessfulCycleAt)}` : 'Awaiting first cycle'
  const summary = health.ingestion?.summary
  const sourcesText = summary
    ? `${String(summary.healthy)}/${String(summary.total)} sources healthy${summary.stale > 0 ? ` · ${String(summary.stale)} stale` : ''}${summary.degraded > 0 ? ` · ${String(summary.degraded)} degraded` : ''}`
    : undefined
  return <p className="status-strip" role="status">
    <span>{workerState}</span>
    <span> · {lastCycle}</span>
    {sourcesText && <span> · {sourcesText}</span>}
  </p>
}

export function networkName(network: string) {
  if (network === 'hedera-testnet' || network === 'hedera:testnet' || network === 'hedera:296') return 'Hedera Testnet'
  if (network === 'hedera-mainnet' || network === 'hedera:mainnet' || network === 'hedera:295') return 'Hedera Mainnet'
  if (network === 'ethereum-mainnet') return 'Ethereum Mainnet'
  if (network === 'ethereum-sepolia' || network === 'sepolia') return 'Ethereum Sepolia'
  return network
}

export function assetMeta(asset: string): { symbol: string; decimals: number } {
  const clean = asset.trim()
  if (clean.toUpperCase() === 'ETH') return { symbol: 'ETH', decimals: 18 }
  if (clean === '0.0.429274' || clean.toLowerCase() === '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238') {
    return { symbol: 'USDC', decimals: 6 }
  }
  if (clean.toUpperCase() === 'HBAR') return { symbol: 'HBAR', decimals: 8 }
  if (clean === '0.0.15058') return { symbol: 'WHBAR', decimals: 8 }
  return { symbol: clean, decimals: 0 }
}

export function baseUnitsToDecimalInput(baseUnits: string, asset: string): string {
  const { decimals } = assetMeta(asset)
  const clean = baseUnits.trim()
  if (!/^\d+$/.test(clean)) return baseUnits
  if (decimals === 0) return BigInt(clean).toString()
  const value = BigInt(clean)
  const divisor = 10n ** BigInt(decimals)
  const whole = (value / divisor).toString()
  const rem = (value % divisor).toString().padStart(decimals, '0').replace(/0+$/, '')
  return rem ? `${whole}.${rem}` : whole
}

export function formatBaseUnits(baseUnits: string, asset: string): string {
  const { symbol, decimals } = assetMeta(asset)
  if (decimals === 0 || !/^\d+$/.test(baseUnits.trim())) return `${baseUnits} ${symbol}`
  const full = baseUnitsToDecimalInput(baseUnits, asset)
  const [whole, frac = ''] = full.split('.')
  if (!frac) return `${whole} ${symbol}`
  if (decimals > 6 && whole !== '0') {
    const shortFrac = frac.slice(0, 6).replace(/0+$/, '')
    return `${shortFrac ? `${whole}.${shortFrac}` : whole} ${symbol}`
  }
  if (decimals > 6 && frac.length > 6) {
    const leadingZeros = /^0*/.exec(frac)?.[0].length ?? 0
    const keep = Math.min(frac.length, Math.max(6, leadingZeros + 4))
    const shortFrac = frac.slice(0, keep).replace(/0+$/, '')
    return `${shortFrac ? `${whole}.${shortFrac}` : whole} ${symbol}`
  }
  return `${full} ${symbol}`
}

export function formatPaymentPrice(baseUnits: string, asset: string) {
  const { symbol, decimals } = assetMeta(asset)
  return decimals > 0
    ? baseUnitsToDecimalInput(baseUnits, asset) + ' ' + symbol
    : baseUnits + ' base units (' + asset + ')'
}

export function decimalInputToBaseUnits(value: string, asset: string): string | null {
  const { decimals } = assetMeta(asset)
  const clean = value.trim()
  if (!/^\d+(?:\.\d+)?$/.test(clean)) return null
  const [whole, frac = ''] = clean.split('.')
  if (frac.length > decimals) return null
  const combined = whole + frac.padEnd(decimals, '0')
  return BigInt(combined).toString()
}
