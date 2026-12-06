import { AtSign, Newspaper, Wallet } from 'lucide-react'
export const groups = {
  wallets: {title: 'Wallets', caption: 'Transfers and DEX swaps', kind: 'wallet', icon: Wallet},
  x: {title: 'X', caption: 'Posts from accounts you follow', kind: 'x_profile', icon: AtSign},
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
    modules?: {
      research?: {details?: {xTimelineConfigured?: boolean; supportedPoolsCount?: number; x402Ready?: boolean}}
      trader?: {
        state: string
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
  if (network === 'hedera-testnet') return 'Hedera Testnet'
  if (network === 'hedera-mainnet') return 'Hedera Mainnet'
  if (network === 'ethereum-mainnet') return 'Ethereum Mainnet'
  if (network === 'ethereum-sepolia' || network === 'sepolia') return 'Ethereum Sepolia'
  return network
}
