import { useRef, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { State, useAPI } from './api'
import { coindeskFeed, SourceSetup, sourceSetup } from './source-setup'
import {
  DirectXPolicyPanel,
  LinkAttributionPanel,
  ManualImportPanel,
  SourceOwnerControls,
  type ManagedSource,
} from './source-controls'
import { Empty, Expandable, External, Fields, Tabs } from './ui-primitives'
import { groupKeys, groups, networkName, SystemStatusStrip, type AttributionLink, type Group, type Health, type SourceHealth } from './watch-data'

const sourceTabLabels: Record<Group, string> = {
  wallets: 'Whale wallets',
  x: 'X accounts',
  news: 'Research feeds',
}

export function AdminSources({group}: {group: Group}) {
  const [adding, setAdding] = useState(false)
  const launch = useRef<HTMLButtonElement>(null)
  const [revision, setRevision] = useState(0)
  const sources = useAPI<{sources: ManagedSource[]}>('/sources', revision)
  const links = useAPI<{links: AttributionLink[]}>('/sources/links', revision)
  const health = useAPI<Health>('/health', revision)
  const details = useAPI<{sources: SourceHealth[]}>('/sources/health', revision)
  const research = health.data?.worker.modules?.research?.details
  const getSources = (key: Group) => sources.data?.sources.filter(source => source.kind === groups[key].kind) ?? []
  const poolCount = research?.supportedPoolsCount
  const sourceLabel = (id: string) => {
    const found = sources.data?.sources.find(item => item.id === id)
    if (!found) return id
    return found.label ?? found.displayName ?? (found.handle ? '@' + found.handle : found.address ?? found.id)
  }
  return <State result={sources}>{() => {
    const list = getSources(group)
    const xSources = getSources('x')
    const walletSources = getSources('wallets')
    const Icon = groups[group].icon
    const action = sourceSetup[group].action
    const refresh = () => { setRevision(value => value + 1) }
    return <div className="stack">
      <SystemStatusStrip health={health.data}/>
      <Tabs
        label="Source type"
        variant="segmented"
        items={groupKeys.map(key => ({
          href: '#/sources/' + key,
          label: sourceTabLabels[key],
          active: key === group,
        }))}
      />
      {group === 'x' && research?.xTimelineConfigured === false && list.length > 0 && (
        <Empty>Background X API polling is off; manage X accounts, Direct-X policies, or import posts manually below.</Empty>
      )}
      <section className="source-setup">
        <div className="source-setup-bar">
          <span className="source-icon"><Icon size={21} aria-hidden="true"/></span>
          {list.length === 0 && <span className="source-empty">{
            {wallets: 'No wallets yet', x: 'No X accounts yet', news: 'No news feeds yet'}[group]
          }</span>}
          <button ref={launch} className="plain-button source-add" aria-controls="source-form" aria-expanded={adding}
            aria-disabled={adding} onClick={() => { setAdding(true); }}><Plus size={16} aria-hidden="true"/>{action}</button>
        </div>
        <div id="source-form" className="source-form-reveal" data-open={adding} aria-hidden={!adding} inert={!adding}>
          <div className="source-form-clip">
            <SourceSetup group={group} open={adding}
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
      {list.map(source => {
          const state = details.data?.sources.find(item => item.sourceId === source.id)
          const relatedLinks = links.data?.links.filter(
            link => link.xSourceId === source.id || link.walletSourceId === source.id,
          ) ?? []
          const fields: [string, ReactNode][] = []
          if (source.handle) fields.push(['Account', '@' + source.handle])
          if (source.xUserId) fields.push(['X user ID', source.xUserId])
          if (source.network) fields.push(['Blockchain', networkName(source.network)])
          if (source.address) fields.push(['Address', source.address])
          if (source.feedUrl) fields.push(['Feed', <External url={source.feedUrl}>Open feed</External>])
          if (source.enabled === false) {
            fields.push(['Monitoring', 'Paused'])
          } else if (group === 'x' && research?.xTimelineConfigured === false) {
            fields.push(['Monitoring', 'Manual / X polling off'])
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
          const cardTitle =
            (source.displayName ?? source.label ?? (source.handle ? '@' + source.handle : source.address) ?? groups[group].title) +
            (source.enabled === false ? ' · Paused' : '')
          return <Expandable key={source.id} title={cardTitle}>
            {fields.length > 0 ? <Fields items={fields}/> : <Empty>Source details unavailable.</Empty>}
            {source.kind === 'x_profile' && source.xUserId && (
              <DirectXPolicyPanel xUserId={source.xUserId} onUpdated={refresh}/>
            )}
            <SourceOwnerControls source={source} onUpdated={refresh}/>
          </Expandable>
        })}
      {group === 'wallets' && list.length > 0 && poolCount !== undefined && <Expandable title="DEX swap verification">
        <Fields items={[[ 'Supported pools', poolCount ]]}/>
      </Expandable>}
      <ManualImportPanel xSources={xSources} onImported={refresh}/>
      <LinkAttributionPanel xSources={xSources} walletSources={walletSources} onLinked={refresh}/>
    </div>
  }}</State>
}
