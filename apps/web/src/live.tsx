import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, ArrowUpRight, Settings2 } from 'lucide-react'
import { State, useAPI } from './api'
import { Empty, Expandable, External, Fields, PrimaryNav, SkipLink, Tabs, Timeline, TimelineItem } from './ui-primitives'
import type { ManagedSource } from './source-controls'
import { date, groups, groupKeys, networkName, SystemStatusStrip, type AttributionLink, type Group, type Health } from './watch-data'
import { NewsView } from './news-view'
import { ResearchView } from './research-view'
import { AboutView } from './about-view'
import { AgentsView } from './agents-view'
import { WaitProgress } from './progress'
import './live.css'
import './photo-preview.css'
import './grid-preview.css'
import './tune-preview.css'

const previewParams = new URLSearchParams(location.search)
const defaultView = !previewParams.has('view') && previewParams.get('tune') !== '1'
const previewMode = defaultView ? 'grid' : previewParams.get('view')
const tunedPreview = defaultView || previewParams.get('tune') === '1'
const shaderSetting = defaultView ? 'dither' : previewParams.get('shader')
const gridPreview = previewMode === 'grid'
const photoPreview = previewMode === 'photo'
const shaderPreview = previewMode === 'shaders'
const ShaderLab = lazy(() => import('./shader-lab'))
const componentLabPreview = previewMode === 'components'
const ComponentLab = lazy(() => import('./component-lab'))
const TuneAtmosphere = lazy(() => import('./shader-lab').then(module => ({default: module.TuneAtmosphere})))
const GridAtmosphere = lazy(() => import('./grid-preview').then(module => ({default: module.GridAtmosphere})))
const GridMark = lazy(() => import('./grid-preview').then(module => ({default: module.GridMark})))
const GridNotFound = lazy(() => import('./grid-preview').then(module => ({default: module.GridNotFound})))
const GridHistory = lazy(() => import('./grid-preview').then(module => ({default: module.GridHistory})))
const referenceLayouts = {
  clipo: lazy(() => import('./clipo-layout')),
  heron: lazy(() => import('./heron-layout')),
  agentmail: lazy(() => import('./agentmail-layout')),
}
const referenceLayout = previewMode === 'clipo' || previewMode === 'heron' || previewMode === 'agentmail'
  ? referenceLayouts[previewMode]
  : undefined

if (gridPreview) document.documentElement.dataset.experiment = 'grid'
if (photoPreview) document.documentElement.dataset.experiment = 'photo'
if (tunedPreview) {
  const nav = defaultView ? 'boxed' : previewParams.get('nav')
  document.documentElement.dataset.tune = '1'
  document.documentElement.dataset.nav = nav === 'boxed' || nav === 'minimal' ? nav : 'underline'
  document.documentElement.dataset.tone = defaultView || previewParams.get('tone') === 'dark' ? 'dark' : 'light'
}


type CorrelatedEvidenceRef = {
  eventId: string
  sourceId: string
  kind: 'official_announcement' | 'wallet_swap' | 'wallet_transfer' | 'unsupported_claim'
  evidenceUrl: string
  publishedAt: string
  assetSymbol: string
  correlationStatus: 'verified_match' | 'ambiguous_attribution'
  attributionSource: string
  attributionVerificationStatus: string
  attributionEvidenceUrl?: string
}
type EventRead = {
  id: string
  sourceId: string
  observedAt: string
  evidenceUrl: string
  eligibleForDecision?: boolean
  kind?: string
  validationOutcome?: string
  summary?: string
  publishedAt?: string
  provenance?: string
  asset?: { symbol: string; network?: string }
  linkedEvidence?: CorrelatedEvidenceRef[]
}
type Decision = {id: string; eventId: string; status: string; action?: string; reason?: {code: string}}
type Source = ManagedSource
type Quote = {network: string; amountInBaseUnits: string; amountOutBaseUnits: string}
type Quotes = {reference: Quote; saucerSwap?: Quote; execution?: Quote}
type TreasuryPermitEvidence = {
  hookAddress: string
  treasurySigner: string
  decisionIdHash: string
  maxAmountIn: string
  expiresAt: string
}
type Evidence = {
  source: {url: string}
  baseline: {action: string; reason: string; quotes?: Quotes}
  finalQuotes?: Quotes
  budgetStatus: string
  researchPayment?: {network: string; txId: string; amountBaseUnits: string; asset: string}
  swapReceipt?: {
    transactionId: string
    actualOutBaseUnits: string
    evidenceUrl: string
    venue?: string
    network?: string
    treasuryPermit?: TreasuryPermitEvidence
  }
  hcs?: {topicId: string; sequence: string}
}

const statusLabels: Record<string, string> = {
  CANDIDATE: 'Awaiting review', RESEARCH: 'Needs research', PENDING: 'Awaiting confirmation',
  CONFIRMED: 'Trade confirmed', SKIPPED: 'Trade skipped',
}
const reasonLabels: Record<string, string> = {
  MARKET_QUOTE_UNAVAILABLE: 'Market quote unavailable',
  STALE_QUOTE: 'Quote was too old',
  OPERATOR_PAUSED: 'Trading was paused',
  RESEARCH_PAYMENT_FAILED: 'Research payment failed',
  SWAP_FAILED: 'Swap failed',
  SWAP_RESERVATION_REJECTED: 'Trade budget was unavailable',
  RESEARCH_RESERVATION_REJECTED: 'Research budget was unavailable',
  INSUFFICIENT_EXPECTED_BENEFIT: 'Skipped: expected benefit below Research + execution cost',
  EVENT_ASSET_MISMATCH: 'Skipped: event asset outside active market pair',
  PAID_RESEARCH_REQUIRED: 'Paid Research verification required before swap',
  REFERENCE_SHORTFALL_EXCEEDED: 'Skipped: execution price deviated from Uniswap v4 reference',
  BENEFIT_UNAVAILABLE: 'Skipped: independent benefit estimate unavailable',
  RESEARCH_BUDGET_EXCEEDED: 'Skipped: Research budget limit reached',
}
const labelReason = (code: string) => reasonLabels[code] ?? code.toLowerCase().replaceAll('_', ' ').replace(/^./, char => char.toUpperCase())
const statusText = (decision?: Decision) => decision ? statusLabels[decision.status] ?? decision.status : 'Signal received'
const detailLink = (kind: 'decisions' | 'events', id: string) => '#/' + kind + '/' + encodeURIComponent(id)

function explorerAddressUrl(network?: string, address?: string): string | undefined {
  if (!network || !address) return undefined
  if (network === 'ethereum-mainnet') return 'https://etherscan.io/address/' + encodeURIComponent(address)
  if (network === 'ethereum-sepolia' || network === 'sepolia') return 'https://sepolia.etherscan.io/address/' + encodeURIComponent(address)
  if (network === 'hedera-testnet') return 'https://hashscan.io/testnet/account/' + encodeURIComponent(address)
  if (network === 'hedera-mainnet') return 'https://hashscan.io/mainnet/account/' + encodeURIComponent(address)
  return undefined
}

function eventTitle(event: EventRead, source?: Source) {
  if (event.summary) return event.summary
  try {
    const url = new URL(event.evidenceUrl)
    const slug = url.pathname.split('/').filter(Boolean).at(-1)
    if (source?.kind === 'official_feed' && slug && /^[a-z0-9]+(?:-[a-z0-9]+){3,}$/i.test(slug)) {
      return decodeURIComponent(slug).replaceAll('-', ' ').replace(/^./, char => char.toUpperCase())
    }
    return source?.label ?? url.hostname
  } catch {
    return source?.label ?? 'Observed signal'
  }
}

function Watch({group}: {group?: Group}) {
  const sources = useAPI<{sources: Source[]}>('/sources')
  const links = useAPI<{links: AttributionLink[]}>('/sources/links')
  const events = useAPI<{events: EventRead[]}>('/events')
  const health = useAPI<Health>('/health')
  const getSources = (key: Group) => sources.data?.sources.filter(source => source.kind === groups[key].kind) ?? []
  const sourceName = (id: string) => {
    const found = sources.data?.sources.find(item => item.id === id)
    if (!found) return id
    return found.displayName ?? found.label ?? (found.handle ? '@' + found.handle : found.address ?? found.id)
  }
  if (group) {
    return <State result={sources}>{() => {
      const list = getSources(group).filter(source => source.enabled !== false)
      const allEvents = events.data?.events ?? []
      return <div className="stack">
        <SystemStatusStrip health={health.data}/>
        {group === 'x' && health.data?.worker.modules?.research?.details?.xTimelineConfigured === false &&
          <Empty>Live X timeline polling is off; manually imported X signals and source profiles are shown below.</Empty>}
        {list.length === 0 && <Empty>{group === 'x' ? 'No X accounts are being watched.' : 'No wallets are being watched.'}</Empty>}
        {list.map(source => {
          const explorer = explorerAddressUrl(source.network, source.address)
          const relatedLinks = (links.data?.links ?? []).filter(
            link => link.xSourceId === source.id || link.walletSourceId === source.id,
          )
          const sourceEvents = allEvents
            .filter(event => event.sourceId === source.id)
            .sort((a, b) => (b.publishedAt ?? b.observedAt).localeCompare(a.publishedAt ?? a.observedAt))
            .slice(0, 5)
          const fields: [string, ReactNode][] = [
            ...(source.handle ? [['Account', <External url={'https://x.com/' + encodeURIComponent(source.handle)}>{'@' + source.handle}</External>] as [string, ReactNode]] : []),
            ...(source.network ? [['Blockchain', networkName(source.network)] as [string, ReactNode]] : []),
            ...(source.address ? [['Address', explorer ? <External url={explorer}>{source.address}</External> : source.address] as [string, ReactNode]] : []),
            ...relatedLinks.map((link, index): [string, ReactNode] => {
              const peerId = link.xSourceId === source.id ? link.walletSourceId : link.xSourceId
              return [
                relatedLinks.length > 1 ? `Linked source ${String(index + 1)}` : 'Linked source',
                `${sourceName(peerId)} · ${link.verificationStatus.replaceAll('_', ' ')}`,
              ]
            }),
          ]
          const title = source.displayName ?? source.label ?? (source.handle ? '@' + source.handle : source.address ?? source.id)
          const summaryTitle = sourceEvents.length > 0 ? `${title} · ${String(sourceEvents.length)} recent` : title
          return <Expandable key={source.id} title={summaryTitle}>
            <Fields items={fields}/>
            <section className="source-activity" aria-label="Recent source activity">
              <h3>{group === 'x' ? 'Recent posts & signals' : 'Recent wallet activity'}</h3>
              {sourceEvents.length > 0 ? <ul className="source-activity-list">
                {sourceEvents.map(event => {
                  const outcome = verificationLabel(event)
                  return <li key={event.id} className="source-activity-item">
                    <strong><a href={detailLink('events', event.id)}>{eventTitle(event, source)}</a></strong>
                    <span className="source-activity-meta">
                      {outcome && <span>{outcome}</span>}
                      {event.asset && <span>{event.asset.symbol}</span>}
                      <time dateTime={event.publishedAt ?? event.observedAt}>{date(event.publishedAt ?? event.observedAt)}</time>
                      <External url={event.evidenceUrl}>Proof</External>
                    </span>
                  </li>
                })}
              </ul> : <p className="policy-muted">No recorded activity yet for this source.</p>}
            </section>
          </Expandable>
        })}
      </div>
    }}</State>
  }
  const cards = groupKeys.map(key => {
    const {title, caption, icon} = groups[key]
    const count = getSources(key).filter(source => source.enabled !== false).length
    return {
      id: key,
      title,
      caption,
      icon,
      status: key === 'news' ? undefined : sources.data ? (count ? `${String(count)} monitored` : 'None monitored') : undefined,
      href: key === 'news' ? '#/news' : '#/watch/' + key,
    }
  })
  if (referenceLayout) {
    const Layout = referenceLayout
    return <Suspense fallback={<WaitProgress label="Loading layout…"/>}>
      <Layout activityHref="#/activity" sources={cards}/>
    </Suspense>
  }
  return <div className="stack">
    <SystemStatusStrip health={health.data}/>
    <div className="watch-grid" aria-label="Signal sources">
      {cards.map(({id, title, caption, icon: Icon, status, href}) => (
        <a className="watch-card" key={id} href={href}>
          <span className="source-icon"><Icon size={28} aria-hidden="true"/></span>
          <span className="watch-card-copy"><strong>{title}</strong><small>{caption}</small></span>
          <span className="watch-card-action">{status ?? 'Open'}<ArrowUpRight size={17} aria-hidden="true"/></span>
        </a>
      ))}
    </div>
  </div>
}

function verificationLabel(event: EventRead): string | undefined {
  if (event.validationOutcome === 'verified_announcement') return 'Verified announcement'
  if (event.validationOutcome === 'confirmed_wallet_swap') return 'Confirmed wallet swap'
  if (event.validationOutcome === 'ordinary_transfer') return 'Ordinary transfer'
  if (event.validationOutcome === 'unsupported_claim') return 'Unverified claim'
  return undefined
}
function provenanceLabel(provenance?: string): string | undefined {
  if (provenance === 'manual_import') return 'Manual import'
  if (provenance === 'x_recent_search') return 'Filtered X search'
  return undefined
}
function eventActivityHint(event?: EventRead): string | undefined {
  if (!event) return undefined
  const parts: string[] = []
  if (event.linkedEvidence && event.linkedEvidence.length > 0) parts.push('Linked evidence')
  if (event.validationOutcome === 'unsupported_claim') parts.push('Unverified claim')
  else if (event.provenance === 'manual_import') parts.push('Manual import')
  return parts.length > 0 ? parts.join(' · ') : undefined
}

const filters = {all: 'All', review: 'To review', trades: 'Trades'} as const
type Filter = keyof typeof filters
function Activity({filter}: {filter: Filter}) {
  const events = useAPI<{events: EventRead[]}>('/events')
  const decisions = useAPI<{decisions: Decision[]}>('/decisions')
  const sources = useAPI<{sources: Source[]}>('/sources')
  const health = useAPI<Health>('/health')
  return <div className="stack">
    <SystemStatusStrip health={health.data}/>
    <Tabs label="Activity filter" variant="segmented" items={(Object.keys(filters) as Filter[]).map(key => ({
      href: key === 'all' ? '#/activity' : '#/activity/' + key, label: filters[key], active: key === filter,
    }))}/>
    <State result={events}>{feed => <State result={decisions}>{published => {
      const sourceById = new Map(sources.data?.sources.map(source => [source.id, source]))
      const eventById = new Map(feed.events.map(event => [event.id, event]))
      const withDecision = new Set(published.decisions.map(decision => decision.eventId))
      const rows = [
        ...published.decisions.map(decision => ({event: eventById.get(decision.eventId), decision, id: decision.id})),
        ...feed.events.filter(event => !withDecision.has(event.id)).map(event => ({event, decision: undefined, id: event.id})),
      ].filter(({decision}) => filter === 'all' || (filter === 'review'
        ? decision?.status === 'CANDIDATE' || decision?.status === 'RESEARCH'
        : decision?.status === 'CONFIRMED' || decision?.status === 'SKIPPED' || decision?.status === 'PENDING'))
        .sort((a, b) => (b.event?.observedAt ?? '').localeCompare(a.event?.observedAt ?? ''))
      if (!rows.length) return <Empty>{filter === 'review' ? 'Nothing to review.' : filter === 'trades' ? 'No trade outcomes yet.' : 'No signals yet.'}</Empty>
      if (gridPreview) return <Suspense fallback={<WaitProgress label="Loading history…"/>}>
        <GridHistory rows={rows.map(({event, decision, id}) => {
          const source = event ? sourceById.get(event.sourceId) : undefined
          const hint = eventActivityHint(event)
          const baseDetail = decision?.reason ? labelReason(decision.reason.code) : source?.label
          const detail = [baseDetail, hint].filter(Boolean).join(' · ') || undefined
          return {
            id,
            href: detailLink(decision ? 'decisions' : 'events', id),
            title: event ? eventTitle(event, source) : 'Market signal',
            detail,
            status: statusText(decision),
            ...(event ? {time: 'Seen ' + date(event.observedAt), timestamp: event.observedAt} : {}),
          }
        })}/>
      </Suspense>
      return <Timeline aria-label="Activity">
        {rows.map(({event, decision, id}) => {
          const source = event ? sourceById.get(event.sourceId) : undefined
          const hint = eventActivityHint(event)
          const baseDetail = decision?.reason ? labelReason(decision.reason.code) : source && event && eventTitle(event, source) !== source.label ? source.label : undefined
          const copyDetail = [baseDetail, hint].filter(Boolean).join(' · ')
          return <TimelineItem key={id} tone={decision?.status.toLowerCase()}>
            <a className="activity-row" href={detailLink(decision ? 'decisions' : 'events', id)}>
              <div className="activity-copy"><strong>{event ? eventTitle(event, source) : 'Market signal'}</strong>
                <small>{copyDetail || null}</small></div>
              <div className="activity-status"><span>{statusText(decision)}</span>
                {event && <time dateTime={event.observedAt}>Seen {date(event.observedAt)}</time>}</div>
            </a>
          </TimelineItem>
        })}
      </Timeline>
    }}</State>}</State>
  </div>
}

function EventDetail({id}: {id: string}) {
  const result = useAPI<{event: EventRead}>('/events/' + encodeURIComponent(safeDecode(id)))
  const sources = useAPI<{sources: Source[]}>('/sources')
  return <State result={result}>{({event}) => {
    const source = sources.data?.sources.find(item => item.id === event.sourceId)
    const verification = verificationLabel(event)
    const intake = provenanceLabel(event.provenance)
    return <div className="stack">
      <h2>{eventTitle(event, source)}</h2>
      <Fields items={[
        ['Seen', date(event.observedAt)],
        ...(event.publishedAt ? [['Published', date(event.publishedAt)] as [string, string]] : []),
        ['Source', <External url={event.evidenceUrl}>{source?.label ?? 'Open original'}</External>],
        ...(verification ? [['Verification', verification] as [string, string]] : []),
        ...(intake ? [['Intake', intake] as [string, string]] : []),
        ...(event.asset ? [['Asset', event.asset.symbol] as [string, string]] : []),
        ...(event.eligibleForDecision === false ? [['Review', 'Not eligible'] as [string, string]] : []),
      ]}/>
      {event.linkedEvidence && event.linkedEvidence.length > 0 && (
        <section className="linked-evidence" aria-label="Linked evidence">
          <h3>Linked evidence</h3>
          {event.linkedEvidence.map(ref => (
            <section key={ref.eventId} className="quote">
              <Fields items={[
                ['Match', ref.correlationStatus === 'verified_match' ? 'Verified match' : 'Ambiguous attribution (unverified)'],
                ['Asset', ref.assetSymbol],
                ['Record', <a href={detailLink('events', ref.eventId)}>Open in Activity</a>],
                ['Proof', <External url={ref.evidenceUrl}>Open original proof</External>],
                ['Attribution', <>
                  {ref.attributionSource} · {ref.attributionVerificationStatus.replaceAll('_', ' ')}
                  {ref.attributionEvidenceUrl && <>{' · '}<External url={ref.attributionEvidenceUrl}>evidence</External></>}
                </>],
              ]}/>
            </section>
          ))}
        </section>
      )}
      <Expandable title="Record details"><Fields items={[[ 'Signal ID', event.id ], ['Source ID', event.sourceId]]}/></Expandable>
    </div>
  }}</State>
}

function ResearchPayment({payment}: {payment: NonNullable<Evidence['researchPayment']>}) {
  const {network, txId, amountBaseUnits, asset} = payment
  const hedera = /^hedera[:-](testnet|mainnet)$/.exec(network)
  const mirrorId = txId.replace(/@(\d+)\./, '-$1-')
  const url = hedera ? 'https://hashscan.io/' + hedera[1] + '/transaction/' + encodeURIComponent(mirrorId) : ''
  return <><External url={url}>{txId}</External> · {amountBaseUnits} base units ({asset})</>
}

function CheckTrace({decision, evidence}: {decision: Decision; evidence?: Evidence}) {
  const trigger = useAPI<{event: EventRead}>('/events/' + encodeURIComponent(decision.eventId))
  const event = trigger.data?.event
  const reason = decision.reason?.code
  return <Timeline aria-label="Check trace">
    <TimelineItem>
      <div className="trace-step">
        <h2>Signal</h2>
        {event && <p>{eventTitle(event, event.sourceId.startsWith('src:feed:') ? {id: event.sourceId, kind: 'official_feed'} : undefined)}</p>}
        <a href={detailLink('events', decision.eventId)}>View original signal</a>
      </div>
    </TimelineItem>
    <TimelineItem tone={decision.status.toLowerCase()}>
      <div className="trace-step">
        <h2>{statusText(decision)}</h2>
        {reason && <p>{labelReason(reason)}</p>}
        {evidence?.swapReceipt && <External url={evidence.swapReceipt.evidenceUrl}>Open swap receipt</External>}
      </div>
    </TimelineItem>
  </Timeline>
}

function DecisionDetail({id}: {id: string}) {
  const result = useAPI<{decision: Decision; evidence?: Evidence}>('/decisions/' + id)
  return <State result={result}>{({decision, evidence}) => <div className="stack trade-check">
    <CheckTrace decision={decision} evidence={evidence}/>
    {(evidence?.researchPayment || evidence?.swapReceipt) && <Expandable title="Receipts"><Fields items={[
      ...(evidence.researchPayment ? [['Research payment', <ResearchPayment payment={evidence.researchPayment}/>] as [string, ReactNode]] : []),
      ...(evidence.swapReceipt ? [
        ['Swap', <External url={evidence.swapReceipt.evidenceUrl}>{evidence.swapReceipt.transactionId}</External>] as [string, ReactNode],
        ...(evidence.swapReceipt.venue ? [['Execution venue', evidence.swapReceipt.venue === 'uniswap-v4' ? 'Uniswap v4' : 'SaucerSwap V2'] as [string, string]] : []),
        ...(evidence.swapReceipt.network ? [['Execution network', networkName(evidence.swapReceipt.network)] as [string, string]] : []),
        ['Actual output', `${evidence.swapReceipt.actualOutBaseUnits} base units`] as [string, string],
        ...(evidence.swapReceipt.treasuryPermit ? [
          [
            'Treasury Gate Hook',
            <External url={'https://sepolia.etherscan.io/address/' + encodeURIComponent(evidence.swapReceipt.treasuryPermit.hookAddress)}>
              {evidence.swapReceipt.treasuryPermit.hookAddress}
            </External>,
          ] as [string, ReactNode],
          ['Treasury signer', evidence.swapReceipt.treasuryPermit.treasurySigner] as [string, string],
        ] : []),
      ] : []),
    ]}/></Expandable>}
    <Expandable title="Record details">
      <Fields items={[
        ['Decision ID', decision.id],
        ...(decision.action ? [['Action', decision.action] as [string, string]] : []),
        ...(evidence ? [
          ['First assessment', labelReason(evidence.baseline.reason)],
          ['Budget check', labelReason(evidence.budgetStatus)],
          ...(evidence.hcs ? [['HCS', `${evidence.hcs.topicId} · #${evidence.hcs.sequence}`]] : []),
        ] as [string, ReactNode][] : []),
      ]}/>
      {([['First quote', evidence?.baseline.quotes], ['Final quote', evidence?.finalQuotes]] as const).map(([label, quotes]) => quotes &&
        <section key={label} className="quote"><h3>{label}</h3><Fields items={Object.entries(quotes).map(([venue, quote]) => {
          const venueLabel = venue === 'reference'
            ? 'Uniswap reference'
            : venue === 'execution'
              ? (quote.network.includes('sepolia') || quote.network.includes('ethereum') ? 'Uniswap v4 execution' : 'Execution')
              : 'SaucerSwap'
          return [venueLabel, `${quote.amountInBaseUnits} → ${quote.amountOutBaseUnits} base units · ${networkName(quote.network)}`]
        })}/></section>
      )}
    </Expandable>
  </div>}</State>
}

function getRoute(): [string, string | undefined] {
  const [route, id] = location.hash.slice(2).split('/');
  return [route || (defaultView ? 'about' : ''), id];
}
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
function App() {
  const [[route, id], setRoute] = useState(getRoute)
  useEffect(() => {
    const sync = () => { setRoute(getRoute()); }
    window.addEventListener('hashchange', sync)
    return () => { window.removeEventListener('hashchange', sync); }
  }, [])
  const isActivity = ['activity', 'events', 'decisions'].includes(route)
  const isAbout = route === 'about'
  const isAgents = route === 'agents'
  const isResearch = route === 'research'
  const agentEnsName = isAgents && id ? safeDecode(id) : undefined
  const isNews = route === 'news' || (route === 'watch' && id === 'news')
  const group = route === 'watch' && !isNews ? groupKeys.find(key => key === id) : undefined
  const detail = id && (route === 'events' || route === 'decisions')
  const filter = route === 'activity' && (id === 'review' || id === 'trades') ? id : 'all'
  const missingGridPage = gridPreview && Boolean(
    (route && !['watch', 'activity', 'events', 'decisions', 'agents', 'news', 'research', 'about'].includes(route))
    || (route === 'watch' && id && !group && !isNews)
    || (route === 'activity' && id && id !== filter),
  )
  const watchHome = !isActivity && !isAgents && !isNews && !isResearch && !isAbout && !group && !missingGridPage
  const shaderHome = shaderPreview && watchHome
  const labHome = componentLabPreview && watchHome
  const showAtmosphere = watchHome || isAbout
  const mainClass = [
    'frame',
    isAbout && 'about-home',
    photoPreview && showAtmosphere && 'photo-home',
    tunedPreview && showAtmosphere && 'tuned-home',
  ].filter(Boolean).join(' ')
  const title = detail ? (route === 'events' ? 'Signal' : 'Trade check') : isAgents ? 'Agents' : isActivity ? 'Activity' : isNews ? 'News' : isResearch ? 'Research signals' : group ? groups[group].title : 'What we watch'
  return <>
    <SkipLink/>
    <header><div className="frame header public-header">
      <a className="brand" href="#/about" aria-label="About Kantora" aria-current={isAbout ? 'page' : undefined}>{gridPreview && !defaultView
        ? <Suspense fallback={<img src="/mark.svg" width="36" height="36" alt=""/>}><GridMark/></Suspense>
        : <img className="brand-mark" src="/mark.svg" width="34" height="34" alt=""/>}Kantora</a>
      <PrimaryNav items={[
        {href: '#/research', label: 'Research', active: isResearch},
        {href: '#/watch', label: 'Watch', active: !isActivity && !isAgents && !isNews && !isResearch && !isAbout},
        {href: '#/news', label: 'News', active: isNews},
        {href: '#/activity', label: 'Activity', active: isActivity},
        {href: '#/agents', label: 'Agents', active: isAgents},
      ]}/>
      <a className="workspace-link" href="/admin"><Settings2 size={16} aria-hidden="true"/>Admin</a>
    </div></header>
    <main className={mainClass} id="content" tabIndex={-1}>
      {photoPreview && showAtmosphere && <div className="photo-backdrop" aria-hidden="true">
        <img src="/kantora-watch-coast.webp" alt="" fetchPriority="high"/>
      </div>}
      {(group || detail || (isAgents && agentEnsName)) && (
        <a className="back" href={group ? '#/watch' : isAgents ? '#/agents' : '#/activity'}>
          <ArrowLeft size={15}/>{group ? 'Watch' : isAgents ? 'Agents' : 'Activity'}
        </a>
      )}
      {gridPreview && showAtmosphere && !tunedPreview && <Suspense fallback={null}><GridAtmosphere/></Suspense>}
      {tunedPreview && showAtmosphere && shaderSetting && shaderSetting !== 'off' &&
        <Suspense fallback={null}><TuneAtmosphere defaultView={defaultView}/></Suspense>}
      {!missingGridPage && !shaderHome && !labHome && !isAbout && !(referenceLayout && watchHome) && <h1>{title}</h1>}
      <div className="content" key={route + '/' + (id ?? '')}>
        {labHome ? <Suspense fallback={<WaitProgress label="Loading lab…"/>}><ComponentLab/></Suspense>
          : shaderHome ? <Suspense fallback={<WaitProgress label="Loading backgrounds…"/>}>
          <ShaderLab><h1>{title}</h1><Watch/></ShaderLab>
        </Suspense>
          : missingGridPage ? <Suspense fallback={<WaitProgress label="Loading…"/>}><GridNotFound/></Suspense>
          : detail ? route === 'events' ? <EventDetail id={id}/> : <DecisionDetail id={id}/>
          : isAbout ? <AboutView/>
          : isAgents ? <AgentsView initialEnsName={agentEnsName}/>
          : isActivity ? <Activity filter={filter}/> : isNews ? <NewsView/> : isResearch ? <ResearchView/> : <Watch group={group}/>}
      </div>
    </main>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App/>)
