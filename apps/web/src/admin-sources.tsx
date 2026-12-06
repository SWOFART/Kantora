import { useRef, useState, type ReactNode } from 'react'
import type { EventFeedResponse, EventRead } from '../../../packages/contracts/src/event-decision-reads.mts'
import { Plus } from 'lucide-react'
import { NewsView } from './news-view'
import { State, useAPI } from './api'
import { SourceSetup, sourceSetup } from './source-setup'
import {
  DirectXPolicyPanel,
  LinkAttributionPanel,
  ManualImportPanel,
  SourceOwnerControls,
  type ManagedSource,
} from './source-controls'
import { Empty, Expandable, External, Fields, Tabs } from './ui-primitives'
import { date, groupKeys, groups, networkName, type AttributionLink, type Group, type Health, type SourceHealth } from './watch-data'

const sourceTabLabels: Record<Group, string> = {
  wallets: 'Watched wallets',
  x: 'X accounts',
  news: 'News feeds',
}

const walletCandidates = [
  {label: 'Arthur Hayes 4', address: '0x6cd66dbdfe289ab83d7311b668ada83a12447e21', tx: '0x17d28aaa0824cbb2db26261dfb7f715d3fe649ca1363abb8fc3c46ce67fc7b11'},
  {label: 'Justin Sun', address: '0x3ddfa8ec3052539b6c9549f12cea2c295cff5296', tx: '0x0ccc865fcd77684a7dc27817b98464f7302c7c9f8b873916aa23fcf8d45ec03a'},
]

function sourceTitle(source: ManagedSource) {
  const handle = source.handle?.replace(/^@+/, '')
  return source.displayName || source.label || (handle ? '@' + handle : source.address || source.id)
}

function originalPostUrl(event: EventRead) {
  try {
    if (!event.postUrl) return undefined
    const url = new URL(event.postUrl)
    if (url.protocol === 'https:' && ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.hostname)
      && /\/status\/\d+(?:\/|$)/.test(url.pathname)) {
      return url.href
    }
  } catch {
    return undefined
  }
  return undefined
}

export function AdminSources({group}: {group: Group}) {
  const [adding, setAdding] = useState(false)
  const [wallet, setWallet] = useState<(typeof walletCandidates)[number]>()
  const launch = useRef<HTMLButtonElement>(null)
  const [revision, setRevision] = useState(0)
  const sources = useAPI<{sources: ManagedSource[]}>('/sources', revision)
  const events = useAPI<EventFeedResponse>('/events', revision)
  const links = useAPI<{links: AttributionLink[]}>('/sources/links', revision)
  const health = useAPI<Health>('/health', revision)
  const details = useAPI<{sources: SourceHealth[]}>('/sources/health', revision)
  const research = health.data?.worker.modules?.research?.details
  const getSources = (key: Group) => sources.data?.sources.filter(source => source.kind === groups[key].kind) ?? []
  const poolCount = research?.supportedPoolsCount
  const sourceLabel = (id: string) => {
    const found = sources.data?.sources.find(item => item.id === id)
    if (!found) return id
    return sourceTitle(found)
  }
  return <State result={sources}>{() => {
    const list = getSources(group)
    const xSources = getSources('x')
    const walletSources = getSources('wallets')
    const action = sourceSetup[group].action
    const refresh = () => { setRevision(value => value + 1) }
    const candidates = walletCandidates.filter(candidate =>
      !walletSources.some(source => source.network === 'ethereum-mainnet' && source.address?.toLowerCase() === candidate.address))
    return <div className="stack">
      <Tabs
        label="Source type"
        variant="segmented"
        items={groupKeys.map(key => ({
          href: '#/sources/' + key,
          label: sourceTabLabels[key],
          active: key === group,
        }))}
      />
      <section className="source-setup">
        <div className="source-setup-bar">
          <strong>{{wallets: 'Wallet watchlist', x: 'Tracked X accounts', news: 'Headlines and Research ingestion'}[group]}</strong>
          <button ref={launch} className="plain-button source-add" aria-controls="source-form" aria-expanded={adding}
            aria-disabled={adding} onClick={() => { setWallet(undefined); setAdding(true) }}><Plus size={16} aria-hidden="true"/>{action}</button>
        </div>
        <div id="source-form" className="source-form-reveal" data-open={adding} aria-hidden={!adding} inert={!adding}>
          <div className="source-form-clip">
            <SourceSetup key={wallet?.address ?? 'manual'} group={group} open={adding} wallet={wallet}
              xAutoResolve={research?.xTimelineConfigured === true}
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
      {group === 'x' && research?.xTimelineConfigured === false && <p className="section-description">
        Fetching original posts requires X API access. Previously fetched posts remain available.
      </p>}
      {group === 'wallets' && candidates.length > 0 && <Expandable title="Suggested Ethereum wallets">
        <ul className="publisher-list">{candidates.map(candidate => <li className="publisher-row" key={candidate.address}>
          <div className="publisher-details">
            <strong><External url={'https://etherscan.io/address/' + candidate.address}>{candidate.label}</External></strong>
            <span>Etherscan label · <External url={'https://etherscan.io/tx/' + candidate.tx}>Transaction evidence</External></span>
          </div>
          <button className="plain-button" type="button" aria-controls="source-form"
            onClick={() => { setWallet(candidate); setAdding(true) }}>Use address</button>
        </li>)}</ul>
      </Expandable>}
      {group !== 'news' && list.map(source => {
          const state = details.data?.sources.find(item => item.sourceId === source.id)
          const relatedLinks = links.data?.links.filter(
            link => (link.xSourceId === source.id || link.walletSourceId === source.id)
              && walletSources.some(walletSource => walletSource.id === link.walletSourceId),
          ) ?? []
          const fields: [string, ReactNode][] = []
          if (source.handle) {
            const handle = source.handle.replace(/^@+/, '')
            fields.push(['Account', <External url={'https://x.com/' + encodeURIComponent(handle)}>{'@' + handle}</External>])
          }
          if (source.xUserId) fields.push(['X user ID', source.xUserId])
          if (source.network) fields.push(['Network', networkName(source.network)])
          if (source.address) fields.push(['Address', source.network === 'ethereum-mainnet'
            ? <External url={'https://etherscan.io/address/' + encodeURIComponent(source.address)}>{source.address}</External>
            : source.address])
          if (source.enabled === false) {
            fields.push(['Monitoring', 'Paused'])
          } else if (state) {
            fields.push(['Monitoring', state.freshness === 'fresh' ? 'Receiving updates' : state.freshness === 'stale' ? 'Updates delayed' : 'Waiting for updates'])
          } else if (details.data) {
            fields.push(['Monitoring', 'Waiting for first check'])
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
          const sourceEvents = events.data?.events.filter(event => event.sourceId === source.id)
            .flatMap(event => {
              const url = group === 'x' ? originalPostUrl(event) : event.evidenceUrl
              return url ? [{event, url}] : []
            })
            .sort((a, b) => (b.event.publishedAt ?? b.event.observedAt).localeCompare(a.event.publishedAt ?? a.event.observedAt))
            .slice(0, 5)
          return <Expandable key={source.id} title={sourceTitle(source) + (source.enabled === false ? ' · Paused' : '')}>
            {fields.length > 0 ? <Fields items={fields}/> : <Empty>Source details unavailable.</Empty>}
            <section className="source-activity">
              <h3>{group === 'x' ? 'Recent X posts' : 'Recent wallet activity'}</h3>
              {events.loading ? <p className="policy-muted">Loading source activity…</p> : events.error ? <Empty error>Could not load source activity.</Empty>
                : sourceEvents?.length ? <ul className="source-activity-list">{sourceEvents.map(({event, url}) => (
                  <li key={event.id} className="source-activity-item">
                    <strong><External url={url}>{event.summary || (event.asset ? event.asset.symbol + ' event' : 'Source evidence')}</External></strong>
                    {url !== event.evidenceUrl && <External url={event.evidenceUrl}>Primary evidence</External>}
                    <time dateTime={event.publishedAt ?? event.observedAt}>{date(event.publishedAt ?? event.observedAt)}</time>
                  </li>
                ))}</ul> : <p className="policy-muted">{group === 'x' ? 'No original posts fetched yet.' : 'No activity recorded for this source.'}</p>}
            </section>
            {source.kind === 'x_profile' && source.xUserId && (
              <DirectXPolicyPanel xUserId={source.xUserId} onUpdated={refresh}/>
            )}
            <SourceOwnerControls source={source} onUpdated={refresh}/>
          </Expandable>
        })}
      {group === 'wallets' && list.length > 0 && poolCount !== undefined && <Expandable title="DEX swap verification">
        <Fields items={[[ 'Supported pools', poolCount ]]}/>
      </Expandable>}
      {group === 'news' ? <NewsView managedFeeds={list} ingestedEvents={events.data?.events ?? []} onUpdated={refresh}/>
        : <Expandable title="Advanced source tools">
        <ManualImportPanel xSources={xSources} onImported={refresh}/>
        <LinkAttributionPanel xSources={xSources} walletSources={walletSources} onLinked={refresh}/>
      </Expandable>}
    </div>
  }}</State>
}
