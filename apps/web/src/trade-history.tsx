import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, Search } from 'lucide-react'
import type { DecisionDetailResponse, DecisionListResponse, DecisionQuoteSet, DecisionRead, EventFeedResponse, EventRead, PublicDecisionDetailResponse } from '../../../packages/contracts/src/event-decision-reads.mts'
import { State, useAPI } from './api'
import { Empty, Expandable, External, Fields, Timeline, TimelineItem } from './ui-primitives'
import { date, formatBaseUnits, networkName } from './watch-data'

const statuses = {
  CANDIDATE: 'Awaiting review',
  RESEARCH: 'Research requested',
  PENDING: 'Awaiting settlement',
  CONFIRMED: 'Swap confirmed',
  SKIPPED: 'No swap placed',
}
const reasonLabels: Record<string, string> = {
  INSUFFICIENT_EXPECTED_BENEFIT: 'Expected benefit did not cover research and execution costs',
  EVENT_ASSET_MISMATCH: 'Event asset does not match the trader target buy asset',
  BENEFIT_UNAVAILABLE: 'Expected benefit could not be estimated',
  REFERENCE_SHORTFALL_EXCEEDED: 'Execution quote fell below the reference threshold',
  OPERATOR_PAUSED: 'Trader was paused',
  PAID_RESEARCH_REQUIRED: 'Trader waited for paid research before placing a swap',
  X_AUTHORIZATION_REQUIRED: 'Trader checked the configured policy for the source account',
  RESERVED: 'Treasury reserved funds for the swap',
  UNASSESSED: 'Budget check was not reached',
}

function truncateText(value: string, max = 110) {
  return value.length > max ? value.slice(0, max - 1).trimEnd() + '…' : value
}

function stripObservedPrefix(summary: string) {
  return summary.replace(/^Observed wallet executed a confirmed\s+/i, '')
}

function formatTriggerTitle(event: EventRead) {
  const summary = event.summary ?? ''
  if (event.kind === 'wallet_swap') {
    return 'Trigger: ' + stripObservedPrefix(summary)
  }
  if (event.kind === 'official_announcement') {
    const assetTag = event.asset?.symbol ? ` (${event.asset.symbol})` : ''
    return `Announcement${assetTag}: ${truncateText(summary, 110)}`
  }
  return truncateText(summary, 110)
}

function resolveSettlementVenue(settlement?: { transactionId: string; venue?: 'saucerswap-v2' | 'uniswap-v4' }) {
  return settlement?.venue ?? (/^0\.0\.\d+/.test(settlement?.transactionId ?? '') ? 'saucerswap-v2' : undefined)
}

function resolveSettlementNetwork(settlement?: { transactionId: string; network?: string }) {
  return settlement?.network ?? (/^0\.0\.\d+/.test(settlement?.transactionId ?? '') ? 'hedera-testnet' : undefined)
}

function reasonLabel(reason: string) {
  return reasonLabels[reason] ?? reason.toLowerCase().replaceAll('_', ' ').replace(/^./, char => char.toUpperCase())
}

function decisionReason(decision: DecisionRead) {
  return 'reason' in decision ? reasonLabel(decision.reason.code) : undefined
}

function decisionTone(status: DecisionRead['status']) {
  if (status === 'CONFIRMED') return 'ok'
  if (status === 'PENDING' || status === 'RESEARCH') return 'attention'
  return 'neutral'
}

function venueLabel(venue: 'uniswap-v4' | 'saucerswap-v2') {
  return venue === 'uniswap-v4' ? 'Uniswap v4' : 'SaucerSwap V2'
}

const decisionFilters = {
  all: 'All statuses',
  SKIPPED: 'No swap',
  PENDING: 'Awaiting settlement',
  RESEARCH: 'Research requested',
  CANDIDATE: 'Awaiting review',
} as const

export function TradeHistory({events, owner = false, preview = false, review = false}: {
  events?: EventFeedResponse['events']
  owner?: boolean
  preview?: boolean
  review?: boolean
}) {
  const [filter, setFilter] = useState<keyof typeof decisionFilters>('all')
  const [query, setQuery] = useState('')
  const [network, setNetwork] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const result = useAPI<DecisionListResponse>('/decisions')
  const eventById = new Map(events?.map(event => [event.id, event]))
  const showFilters = owner && !preview

  useEffect(() => {
    if (!showFilters) return
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('keydown', focusSearch)
    return () => { window.removeEventListener('keydown', focusSearch) }
  }, [showFilters])

  return <State result={result}>{({decisions}) => {
    const term = query.trim().toLowerCase()
    const rows = decisions.filter(decision => {
      if (owner && preview) return true
      return review ? decision.status !== 'CONFIRMED' : decision.status === 'CONFIRMED'
    }).map(decision => {
      const event = eventById.get(decision.eventId)
      const settlement = decision.status === 'CONFIRMED' ? decision.settlement : undefined
      const settlementVenue = resolveSettlementVenue(settlement)
      const venue = settlementVenue ? venueLabel(settlementVenue) : undefined
      const settlementNetwork = resolveSettlementNetwork(settlement)
      const title = decision.status === 'CONFIRMED'
        ? (venue ? (event?.asset?.symbol ? `${venue} swap · ${event.asset.symbol}` : `${venue} swap`) : statuses[decision.status])
        : (event ? formatTriggerTitle(event) : statuses[decision.status])
      const detail = decision.status === 'CONFIRMED'
        ? (event?.summary ? `Trigger: ${stripObservedPrefix(event.summary)}` : (settlement?.transactionId ?? statuses[decision.status]))
        : (decisionReason(decision) ?? statuses[decision.status])
      return {decision, event, settlement, settlementNetwork, venue, title, detail, timestamp: settlement?.settledAt ?? event?.observedAt}
    })
    const networks = [...new Set(rows.flatMap(({settlementNetwork}) => settlementNetwork ? [settlementNetwork] : []))]
    const visible = rows.filter(({decision, event, settlementNetwork, title, detail, venue}) =>
      (filter === 'all' || decision.status === filter) &&
      (!network || settlementNetwork === network) &&
      (!term || [decision.id, title, detail, event?.asset?.symbol, venue, settlementNetwork]
        .some(value => value?.toLowerCase().includes(term))))
      .sort((a, b) => {
        if (!owner) {
          const hederaFirst = Number(b.settlementNetwork === 'hedera-testnet') - Number(a.settlementNetwork === 'hedera-testnet')
          if (hederaFirst) return hederaFirst
        }
        return (b.timestamp ?? '').localeCompare(a.timestamp ?? '')
      })
    const displayed = (() => {
      if (!preview) return visible
      const confirmed = visible.filter(row => row.decision.status === 'CONFIRMED').slice(0, 2)
      const confirmedIds = new Set(confirmed.map(row => row.decision.id))
      const remaining = visible.filter(row => !confirmedIds.has(row.decision.id)).slice(0, Math.max(0, 5 - confirmed.length))
      return [...confirmed, ...remaining]
        .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
    })()

    if (owner) return <div className="stack">
      {showFilters && <div className="transaction-controls">
        <label className="console-filter">
          Search
          <span className="console-search"><Search size={16} aria-hidden="true"/>
            <input ref={search} type="search" value={query} onChange={event => { setQuery(event.target.value) }}
              placeholder="Transaction ID, asset or decision" aria-keyshortcuts="Control+K Meta+K"/>
            <kbd aria-hidden="true">⌘ / Ctrl K</kbd>
          </span>
        </label>
        {review && <label className="console-filter">Status
          <select value={filter} onChange={event => { setFilter(event.target.value as keyof typeof decisionFilters) }}>
            {Object.entries(decisionFilters)
              .map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>}
        {!review && <label className="console-filter">Network
          <select value={network} onChange={event => { setNetwork(event.target.value) }}>
            <option value="">All networks</option>
            {networks.map(item => <option key={item} value={item}>{networkName(item)}</option>)}
          </select>
        </label>}
      </div>}
      <div className="console-panel console-table-scroll" role="region" aria-label={review ? 'Decisions for review' : 'Trader transactions'} tabIndex={0}>
        <table className="console-table transaction-table">
          <thead><tr><th scope="col">Decision</th><th scope="col">Status</th><th scope="col">Venue</th><th scope="col">Time</th></tr></thead>
          <tbody>{displayed.length ? displayed.map(({decision, settlementNetwork, title, detail, venue, timestamp}) => (
            <tr key={decision.id}>
              <th scope="row">
                <a className="console-row-link" href={(preview && decision.status !== 'CONFIRMED' || review ? '#/review/' : '#/transactions/') + encodeURIComponent(decision.id)}>
                  {title}<ArrowUpRight size={14} aria-hidden="true"/>
                </a>
                {detail !== title && <span className="console-table-subtitle">{detail}</span>}
              </th>
              <td><span className="console-status" data-status={decisionTone(decision.status)}>{statuses[decision.status]}</span></td>
              <td>{venue ?? '—'}{settlementNetwork && <span className="console-table-subtitle">{networkName(settlementNetwork)}</span>}</td>
              <td>{timestamp ? <time dateTime={timestamp}>{date(timestamp)}</time> : '—'}</td>
            </tr>
          )) : <tr><td className="console-table-empty" colSpan={4}>
            {rows.length ? 'No results match these filters.' : review ? 'No Trader decisions recorded.' : 'No confirmed swaps recorded.'}
          </td></tr>}</tbody>
        </table>
      </div>
    </div>

    return displayed.length ? <Timeline aria-label="Confirmed swaps">
      {displayed.map(({decision, title, detail, timestamp}) =>
        <TimelineItem key={decision.id} tone="confirmed">
          <a className="activity-row" href={'#/decisions/' + encodeURIComponent(decision.id)}>
            <div className="activity-copy"><strong>{title}</strong><small>{detail === title ? 'View settlement receipt' : detail}</small></div>
            {timestamp && <time dateTime={timestamp}>{date(timestamp)}</time>}
          </a>
        </TimelineItem>,
      )}
    </Timeline> : <Empty>No confirmed swaps recorded.</Empty>
  }}</State>
}

export function TradeDetail({id, owner = false}: {id: string; owner?: boolean}) {
  const result = useAPI<DecisionDetailResponse | PublicDecisionDetailResponse>('/decisions/' + id)
  return <State result={result}>{({decision, evidence}) => {
    const swap = evidence?.swapReceipt
    const assessment = evidence && 'assessment' in evidence ? evidence.assessment : undefined
    const checks = owner && evidence && 'baseline' in evidence ? evidence : undefined
    const payment = checks?.researchPayment
    const reason = decisionReason(decision)
    const settledAt = swap?.settledAt
    const transactionPath = payment?.txId.replace(/@(\d+)\./, '-$1-')
    const swapVenue = resolveSettlementVenue(swap)
    const swapNetwork = resolveSettlementNetwork(swap)
    const swapFields: [string, ReactNode][] = []
    if (swap) {
      swapFields.push(['Swap receipt', <External url={swap.evidenceUrl}>{swap.transactionId}</External>])
      if (swapVenue) swapFields.push(['Venue', venueLabel(swapVenue)])
      if (swapNetwork) swapFields.push(['Network', networkName(swapNetwork)])
      if (settledAt) swapFields.push(['Settled', date(settledAt)])
      if (swap.actualInBaseUnits !== undefined) swapFields.push(['Sent', swap.actualInBaseUnits + ' base units'])
      swapFields.push(['Received', swap.actualOutBaseUnits + ' base units'])
      swapFields.push(['Network fee', formatBaseUnits(swap.fee.amountBaseUnits, swap.fee.asset)])
    }
    const trigger = assessment?.sourceKind === 'wallet_swap' ? 'Observed wallet swap'
      : assessment?.sourceKind === 'official_announcement' ? 'Verified announcement' : undefined
    return <div className={owner ? "console-stack" : "stack"}>
      {!owner && assessment && <section className="detail-section" aria-label="Why Trader acted">
        <h2>Why Trader acted</h2>
        <Fields items={[
          ...(trigger ? [['Trigger', trigger] as [string, string]] : []),
          ['Initial assessment', reasonLabel(assessment.initialReason)],
          ...(assessment.paidResearch ? [['Research', 'Trader evaluated a signed signal purchased via x402'] as [string, string]] : []),
          ...(assessment.costCheckPassed ? [['Trading decision', 'Estimated benefit cleared the research and execution cost threshold'] as [string, string]] : []),
          ['Treasury check', reasonLabel(assessment.budgetStatus)],
        ]}/>
      </section>}
      <section className={owner ? 'console-panel decision-panel' : 'detail-section'} aria-label="Decision outcome">
        {owner ? <div className="console-section-heading">
          <h2>Outcome</h2><span className="console-status" data-status={decisionTone(decision.status)}>{statuses[decision.status]}</span>
        </div> : <h2>{statuses[decision.status]}</h2>}
        {reason && <p>{reason}</p>}
        {swap ? <Fields items={swapFields}/> : decision.status === 'CONFIRMED' && <Empty>Receipt details are unavailable.</Empty>}
      </section>
      {checks && <section className="console-panel decision-panel" aria-label="Decision checks">
        <h2>Decision checks</h2>
        <Fields items={[
          ['Analyzed market event', <External url={checks.source.url}>Open market event</External>],
          ['Initial assessment', reasonLabel(checks.baseline.reason)],
          ['Treasury', reasonLabel(checks.budgetStatus)],
          ...(payment && transactionPath ? [
            ['x402 Research payment', <External url={'https://hashscan.io/' + (payment.network.includes('mainnet') ? 'mainnet' : 'testnet') + '/transaction/' + encodeURIComponent(transactionPath)}>{formatBaseUnits(payment.amountBaseUnits, payment.asset) + ' · ' + networkName(payment.network)}</External>],
          ] as [string, ReactNode][] : []),
        ]}/>
      </section>}
      {swap?.treasuryPermit && <Expandable title="Treasury authorization">
        <Fields items={[
          ['Hook', <External url={'https://sepolia.etherscan.io/address/' + encodeURIComponent(swap.treasuryPermit.hookAddress)}>{swap.treasuryPermit.hookAddress}</External>],
          ['Treasury signer', swap.treasuryPermit.treasurySigner],
        ]}/>
      </Expandable>}
      {evidence?.hcs && <Expandable title="Hedera attestation"><Fields items={[
        ['Topic and sequence', <External url={'https://hashscan.io/testnet/topic/' + encodeURIComponent(evidence.hcs.topicId)}>{evidence.hcs.topicId + ' · #' + evidence.hcs.sequence}</External>],
        ['Digest', evidence.hcs.digest],
      ]}/></Expandable>}
      {checks && (checks.baseline.quotes || checks.finalQuotes) && <Expandable title="Recorded quotes">
        {checks.baseline.quotes && <QuoteDetails label="Initial quotes" quotes={checks.baseline.quotes}/>}
        {checks.finalQuotes && <QuoteDetails label="Final quotes" quotes={checks.finalQuotes}/>}
      </Expandable>}
    </div>
  }}</State>
}


function QuoteDetails({label, quotes}: {label: string; quotes: DecisionQuoteSet}) {
  const venues = quotes.execution
    ? [
        ['Uniswap v4 reference', quotes.reference],
        ['Uniswap v4 execution', quotes.execution],
      ] as const
    : [
        ['Uniswap reference', quotes.reference],
        ['SaucerSwap V2 execution', quotes.saucerSwap],
      ] as const
  return <section className="quote"><h3>{label}</h3>
    <Fields items={venues.map(([venue, quote]): [string, string] => [
      venue, quote.amountInBaseUnits + ' → ' + quote.amountOutBaseUnits + ' base units · ' + networkName(quote.network),
    ])}/>
  </section>
}
