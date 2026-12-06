import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, ArrowUpRight, AtSign, Newspaper, Plus, Wallet } from 'lucide-react'
import { Empty, Expandable, PrimaryNav, Tabs, Timeline, TimelineItem } from './ui-primitives'
import { coindeskFeed, SourceSetup, sourceSetup } from './source-setup'
import {
  DirectXPolicyPanel,
  LinkAttributionPanel,
  ManualImportPanel,
  OwnerBar,
  SourceOwnerControls,
  type ManagedSource,
} from './source-controls'
import { AgentsView } from './agents-view'
import { WaitProgress } from './progress'
import './live.css'
import './photo-preview.css'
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
type SourceHealth = {sourceId: string; freshness: string; lastErrorMessage?: string; searchWindowGap?: boolean}
type AttributionLink = {
  id: string
  xSourceId: string
  walletSourceId: string
  verificationStatus: string
  provenance: { kind: string; source: string; recordedAt: string; evidenceUrl?: string }
}
type Health = {
  status?: string
  worker: {
    running?: boolean
    paused?: boolean
    lastSuccessfulCycleAt?: string | null
    modules?: {research?: {details?: {xTimelineConfigured?: boolean; supportedPoolsCount?: number}}}
  }
  ingestion?: {summary: {total: number; healthy: number; stale: number; degraded: number}}
}
type Quote = {network: string; amountInBaseUnits: string; amountOutBaseUnits: string}
type Quotes = {reference: Quote; saucerSwap: Quote}
type Evidence = {
  source: {url: string}
  baseline: {action: string; reason: string; quotes?: Quotes}
  finalQuotes?: Quotes
  budgetStatus: string
  researchPayment?: {network: string; txId: string; amountBaseUnits: string; asset: string}
  swapReceipt?: {transactionId: string; actualOutBaseUnits: string; evidenceUrl: string}
  hcs?: {topicId: string; sequence: string}
}

type APIResult<T> = {data?: T; loading: boolean; error?: string}

function useAPI<T>(path: string, revision = 0): APIResult<T> {
  const [result, setResult] = useState<APIResult<T>>({loading: true})
  useEffect(() => {
    const controller = new AbortController()
    setResult({loading: true})
    fetch('/api' + path, {signal: controller.signal}).then(async response => {
      if (!response.ok) throw new Error(response.status === 404 ? 'Record not found.' : 'Could not load data.')
      const data = await response.json() as T
      if (!controller.signal.aborted) setResult({data, loading: false})
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({loading: false, error: error instanceof Error ? error.message : 'Could not load data.'})
    })
    return () => { controller.abort(); }
  }, [path, revision])
  return result
}

function State<T>({result, children}: {result: APIResult<T>; children: (data: T) => ReactNode}) {
  if (result.loading) return <WaitProgress label="Loading…"/>
  if (!result.data) return <Empty error>{result.error}</Empty>
  return children(result.data)
}

const groups = {
  wallets: {title: 'Wallets', caption: 'Transfers and DEX swaps', kind: 'wallet', icon: Wallet},
  x: {title: 'X', caption: 'Posts from accounts you follow', kind: 'x_profile', icon: AtSign},
  news: {title: 'News', caption: 'Announcements from feeds', kind: 'official_feed', icon: Newspaper},
}
type Group = keyof typeof groups
const groupKeys = Object.keys(groups) as Group[]
const utc = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC'})
const date = (value: string) => utc.format(new Date(value)) + ' UTC'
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
}
const labelReason = (code: string) => reasonLabels[code] ?? code.toLowerCase().replaceAll('_', ' ').replace(/^./, char => char.toUpperCase())
const statusText = (decision?: Decision) => decision ? statusLabels[decision.status] ?? decision.status : 'Signal received'
const detailLink = (kind: 'decisions' | 'events', id: string) => '#/' + kind + '/' + encodeURIComponent(id)

function External({url, children}: {url: string; children: ReactNode}) {
  if (!url.startsWith('https://')) return <>{children}</>
  return <a className="external" href={url} target="_blank" rel="noreferrer">{children}<ArrowUpRight size={14}/></a>
}

function Fields({items}: {items: [string, ReactNode][]}) {
  return <dl>{items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
}

function SystemStatusStrip({health}: {health?: Health}) {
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

function eventTitle(event: EventRead, source?: Source) {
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

function Watch({
  group,
  ownerToken,
  onSetToken,
}: {
  group?: Group
  ownerToken: string
  onSetToken: (next: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const launch = useRef<HTMLButtonElement>(null)
  const [revision, setRevision] = useState(0)
  const sources = useAPI<{sources: Source[]}>('/sources', revision)
  const links = useAPI<{links: AttributionLink[]}>('/sources/links', revision)
  const health = useAPI<Health>('/health', revision)
  const details = useAPI<{sources: SourceHealth[]}>('/sources/health', revision)
  const research = health.data?.worker.modules?.research?.details
  const getSources = (key: Group) => sources.data?.sources.filter(source => source.kind === groups[key].kind) ?? []
  const poolCount = research?.supportedPoolsCount
  const counts = (key: Group) => {
    const count = sources.data ? getSources(key).length : undefined
    if (count === undefined) return undefined
    if (count === 0) return 'None set up'
    return `${String(count)} configured`
  }
  const sourceLabel = (id: string) => {
    const found = sources.data?.sources.find(item => item.id === id)
    if (!found) return id
    return found.label ?? found.displayName ?? (found.handle ? '@' + found.handle : found.address ?? found.id)
  }
  if (!group && referenceLayout) {
    const Layout = referenceLayout
    return <Suspense fallback={<WaitProgress label="Loading layout…"/>}>
      <Layout activityHref="#/activity" sources={groupKeys.map(key => ({
        id: key,
        title: groups[key].title,
        caption: groups[key].caption,
        status: counts(key),
        href: '#/watch/' + key,
      }))}/>
    </Suspense>
  }
  if (!group) return <div className="stack">
    <SystemStatusStrip health={health.data}/>
    <div className="watch-grid" aria-label="Signal sources">
      {groupKeys.map(key => {
        const {title, caption, icon: Icon} = groups[key]
        const configured = counts(key)
        const list = getSources(key)
        return <a className="watch-card" key={key} href={'#/watch/' + key}>
          <span className="source-icon"><Icon size={28} aria-hidden="true"/></span>
          <span className="watch-card-copy"><strong>{title}</strong><small>{caption}</small></span>
          <span className="watch-card-action">{list.length > 0 ? configured : sources.data ? sourceSetup[key].action : 'Open'}<ArrowUpRight size={17} aria-hidden="true"/></span>
        </a>
      })}
    </div>
  </div>
  return <State result={sources}>{() => {
    const list = getSources(group)
    const xSources = getSources('x')
    const walletSources = getSources('wallets')
    const Icon = groups[group].icon
    const action = sourceSetup[group].action
    const refresh = () => { setRevision(value => value + 1) }
    return <div className="stack">
      <SystemStatusStrip health={health.data}/>
      <OwnerBar ownerToken={ownerToken} onSetToken={onSetToken}/>
      {group === 'x' && research?.xTimelineConfigured === false && list.length > 0 && <Empty>X monitoring is off.</Empty>}
      <section className="source-setup">
        <div className="source-setup-bar">
          <span className="source-icon"><Icon size={21} aria-hidden="true"/></span>
          {list.length === 0 && <span className="source-empty">{
            {wallets: 'No wallets yet', x: 'No X accounts yet', news: 'No news feeds yet'}[group]
          }</span>}
          <button ref={launch} className="plain-button source-add" aria-controls="source-form" aria-expanded={adding}
            aria-disabled={adding} onClick={() => { setAdding(true); }}><Plus size={16} aria-hidden="true"/>{action}</button>
        </div>
        <div id="source-form" className="source-form-reveal" data-open={adding} inert={!adding}>
          <div className="source-form-clip">
            <SourceSetup group={group} open={adding}
              ownerToken={ownerToken}
              xAutoResolve={research?.xTimelineConfigured === true}
              feedAdded={list.some(source => source.feedUrl?.replace(/\/$/, '') === coindeskFeed.slice(0, -1))}
              onCancel={() => {
                setAdding(false)
                launch.current?.focus({preventScroll: true})
              }} onAdded={() => {
                refresh()
                setAdding(false)
              }}/>
          </div>
        </div>
      </section>
      {(group === 'wallets' || group === 'x') && (
        <LinkAttributionPanel xSources={xSources} walletSources={walletSources} ownerToken={ownerToken} onLinked={refresh}/>
      )}
      <ManualImportPanel ownerToken={ownerToken} onImported={refresh}/>
      {list.map(source => {
          const state = details.data?.sources.find(item => item.sourceId === source.id)
          const relatedLinks = links.data?.links.filter(
            link => link.xSourceId === source.id || link.walletSourceId === source.id,
          ) ?? []
          const fields: [string, ReactNode][] = []
          if (source.handle) fields.push(['Account', '@' + source.handle])
          if (source.xUserId) fields.push(['X user ID', source.xUserId])
          if (source.network) fields.push([
            'Blockchain',
            source.network === 'hedera-testnet'
              ? 'Hedera Testnet'
              : source.network === 'ethereum-mainnet'
                ? 'Ethereum Mainnet'
                : source.network,
          ])
          if (source.address) fields.push(['Address', source.address])
          if (source.feedUrl) fields.push(['Feed', <External url={source.feedUrl}>Open feed</External>])
          if (source.enabled === false) {
            fields.push(['Monitoring', 'Paused'])
          } else if (state) {
            fields.push(['Monitoring', state.freshness === 'fresh' ? 'Receiving updates' : state.freshness === 'stale' ? 'Updates delayed' : 'Waiting for updates'])
          } else if (details.data) {
            fields.push(['Monitoring', group === 'x' && research?.xTimelineConfigured === false ? 'Off' : 'Waiting for first check'])
          }
          if (state?.searchWindowGap === true) {
            fields.push(['Recovery gap', 'Outage exceeded 7-day X Recent Search window'])
          }
          if (source.enabled !== false && state?.freshness !== 'fresh' && state?.lastErrorMessage) {
            fields.push(['Last error', state.lastErrorMessage])
          }
          relatedLinks.forEach((link, index) => {
            const peerId = link.xSourceId === source.id ? link.walletSourceId : link.xSourceId
            const linkLabel = relatedLinks.length > 1 ? `Linked source ${String(index + 1)}` : 'Linked source'
            fields.push([
              linkLabel,
              <>
                {sourceLabel(peerId)} · {link.verificationStatus.replaceAll('_', ' ')} ({link.provenance.source})
                {link.provenance.evidenceUrl && (
                  <>
                    {' · '}
                    <External url={link.provenance.evidenceUrl}>evidence</External>
                  </>
                )}
              </>,
            ])
          })
          const cardTitle =
            (source.displayName ?? source.label ?? (source.handle ? '@' + source.handle : source.address) ?? groups[group].title) +
            (source.enabled === false ? ' · Paused' : '')
          return <Expandable key={source.id} title={cardTitle}>
            {fields.length > 0 ? <Fields items={fields}/> : <Empty>Source details unavailable.</Empty>}
            {source.kind === 'x_profile' && source.xUserId && (
              <DirectXPolicyPanel xUserId={source.xUserId} ownerToken={ownerToken} onUpdated={refresh}/>
            )}
            {ownerToken && <SourceOwnerControls source={source} ownerToken={ownerToken} onUpdated={refresh}/>}
          </Expandable>
        })}
      {group === 'wallets' && list.length > 0 && poolCount !== undefined && <Expandable title="DEX swap verification">
        <Fields items={[[ 'Supported pools', poolCount ]]}/>
      </Expandable>}
    </div>
  }}</State>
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
        ...(event.summary ? [['Summary', event.summary] as [string, string]] : []),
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
  const hedera = /^hedera:(testnet|mainnet)$/.exec(network)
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
      ...(evidence.swapReceipt ? [['Swap', <External url={evidence.swapReceipt.evidenceUrl}>{evidence.swapReceipt.transactionId}</External>] as [string, ReactNode],
        ['Actual output', `${evidence.swapReceipt.actualOutBaseUnits} base units`] as [string, string]] : []),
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
        <section key={label} className="quote"><h3>{label}</h3><Fields items={Object.entries(quotes).map(([venue, quote]) =>
          [venue === 'reference' ? 'Uniswap reference' : 'SaucerSwap', `${quote.amountInBaseUnits} → ${quote.amountOutBaseUnits} base units · ${quote.network}`]
        )}/></section>
      )}
    </Expandable>
  </div>}</State>
}

function getRoute(): [string, string | undefined] {
  const [route, id] = location.hash.slice(2).split('/');
  return [route, id];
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
  const [ownerToken, setOwnerToken] = useState('')
  useEffect(() => {
    const sync = () => { setRoute(getRoute()); }
    window.addEventListener('hashchange', sync)
    return () => { window.removeEventListener('hashchange', sync); }
  }, [])
  const isActivity = ['activity', 'events', 'decisions'].includes(route)
  const isAgents = route === 'agents'
  const agentEnsName = isAgents && id ? safeDecode(id) : undefined
  const group = route === 'watch' ? groupKeys.find(key => key === id) : undefined
  const detail = id && (route === 'events' || route === 'decisions')
  const filter = route === 'activity' && (id === 'review' || id === 'trades') ? id : 'all'
  const missingGridPage = gridPreview && Boolean(
    (route && !['watch', 'activity', 'events', 'decisions', 'agents'].includes(route))
    || (route === 'watch' && id && !group)
    || (route === 'activity' && id && id !== filter),
  )
  const watchHome = !isActivity && !isAgents && !group && !missingGridPage
  const shaderHome = shaderPreview && watchHome
  const labHome = componentLabPreview && watchHome
  const mainClass = ['frame', photoPreview && watchHome && 'photo-home', tunedPreview && watchHome && 'tuned-home'].filter(Boolean).join(' ')
  const title = detail ? (route === 'events' ? 'Signal' : 'Trade check') : isAgents ? 'Agents' : isActivity ? 'Activity' : group ? groups[group].title : 'What we watch'
  return <>
    <a className="skip" href="#content" onClick={event => {
      event.preventDefault()
      document.getElementById('content')?.focus()
    }}>Skip to content</a>
    <header><div className="frame header">
      <a className="brand" href="#/watch">{gridPreview
        ? <Suspense fallback={<img src="/mark.svg" width="36" height="36" alt=""/>}><GridMark/></Suspense>
        : <img src="/mark.svg" width="30" height="30" alt=""/>}Kantora</a>
      <PrimaryNav items={[
        {href: '#/watch', label: 'Watch', active: !isActivity && !isAgents},
        {href: '#/activity', label: 'Activity', active: isActivity},
        {href: '#/agents', label: 'Agents', active: isAgents},
      ]}/>
    </div></header>
    <main className={mainClass} id="content" tabIndex={-1}>
      {photoPreview && watchHome && <div className="photo-backdrop" aria-hidden="true">
        <img src="/kantora-watch-coast.webp" alt="" fetchPriority="high"/>
      </div>}
      {(group || detail || (isAgents && agentEnsName)) && (
        <a className="back" href={group ? '#/watch' : isAgents ? '#/agents' : '#/activity'}>
          <ArrowLeft size={15}/>{group ? 'Watch' : isAgents ? 'Agents' : 'Activity'}
        </a>
      )}
      {gridPreview && watchHome && !tunedPreview && <Suspense fallback={null}><GridAtmosphere/></Suspense>}
      {tunedPreview && watchHome && shaderSetting && shaderSetting !== 'off' &&
        <Suspense fallback={null}><TuneAtmosphere defaultView={defaultView}/></Suspense>}
      {!missingGridPage && !shaderHome && !labHome && !(referenceLayout && watchHome) && <h1>{title}</h1>}
      <div className="content" key={route + '/' + (id ?? '')}>
        {labHome ? <Suspense fallback={<WaitProgress label="Loading lab…"/>}><ComponentLab/></Suspense>
          : shaderHome ? <Suspense fallback={<WaitProgress label="Loading backgrounds…"/>}>
          <ShaderLab><h1>{title}</h1><Watch ownerToken={ownerToken} onSetToken={setOwnerToken}/></ShaderLab>
        </Suspense>
          : missingGridPage ? <Suspense fallback={<WaitProgress label="Loading…"/>}><GridNotFound/></Suspense>
          : detail ? route === 'events' ? <EventDetail id={id}/> : <DecisionDetail id={id}/>
          : isAgents ? <AgentsView initialEnsName={agentEnsName}/>
          : isActivity ? <Activity filter={filter}/> : <Watch group={group} ownerToken={ownerToken} onSetToken={setOwnerToken}/>}
      </div>
    </main>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App/>)
