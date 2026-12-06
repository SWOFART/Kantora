import { useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { EventRead } from '../../../packages/contracts/src/event-decision-reads.mts'
import { useAPI } from './api'
import { WaitProgress } from './progress'
import { Empty, Expandable, External } from './ui-primitives'
import { SourceOwnerControls, type ManagedSource } from './source-controls'
import { date } from './watch-data'

const filters = {all: 'All', markets: 'Market news', protocols: 'Protocol updates'} as const
type Filter = keyof typeof filters
type News = {
  feeds: {id: string; label: string; group: Exclude<Filter, 'all'>; url: string; status: 'current' | 'unavailable' | 'stale'}[]
  items: {url: string; title: string; feedId: string; publishedAt: string}[]
}
const pageSize = 15

function feedKey(value: string) {
  const url = new URL(value)
  return url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/+$/, '') + url.search
}

function Publishers({feeds, managedFeeds, ingestedEvents, onUpdated}: {
  feeds: News['feeds']
  managedFeeds: ManagedSource[]
  ingestedEvents: readonly EventRead[]
  onUpdated: () => void
}) {
  const publishers = new Map<string, {
    label: string
    url: string
    headlineFeed?: News['feeds'][number]
    managed: ManagedSource[]
  }>()
  for (const feed of feeds) {
    publishers.set(feedKey(feed.url), {label: feed.label, url: feed.url, headlineFeed: feed, managed: []})
  }
  for (const source of managedFeeds) {
    if (!source.feedUrl) continue
    const key = feedKey(source.feedUrl)
    const publisher = publishers.get(key) ?? {label: source.label ?? new URL(source.feedUrl).hostname, url: source.feedUrl, managed: []}
    publisher.managed.push(source)
    publishers.set(key, publisher)
  }
  if (!publishers.size) return null

  return <Expandable title="Publishers">
    <ul className="publisher-list">{[...publishers].map(([key, {label, url, headlineFeed, managed}]) => {
      const recent = !headlineFeed
        ? ingestedEvents.filter(event => managed.some(source => source.id === event.sourceId)).slice(0, 3)
        : []
      return (
      <li key={key} className="publisher-row">
        <div className="publisher-details">
          <strong><External url={url}>{label}</External></strong>
          <span>
            {headlineFeed && (headlineFeed.group === 'markets' ? 'Market news' : 'Protocol updates')}
            {headlineFeed && ' · '}
            {managed.some(source => source.enabled !== false) ? 'Research ingestion on'
              : managed.length ? 'Research ingestion paused' : 'Headlines only'}
          </span>
          {headlineFeed && headlineFeed.status !== 'current' && <span>
            {headlineFeed.status === 'stale' ? 'Headlines delayed' : 'Headlines unavailable'}
          </span>}
        </div>
        {managed.map(source => <SourceOwnerControls key={source.id} source={source} onUpdated={onUpdated}/>)}
        {recent.length > 0 && <ul className="publisher-posts">{recent.map(event => (
          <li key={event.id}><External url={event.evidenceUrl}>{event.summary || 'Ingested article'}</External></li>
        ))}</ul>}
      </li>
      )
    })}</ul>
  </Expandable>
}

export function NewsView({managedFeeds, ingestedEvents, onUpdated}: {
  managedFeeds: ManagedSource[]
  ingestedEvents: readonly EventRead[]
  onUpdated: () => void
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [limit, setLimit] = useState(pageSize)
  const [revision, setRevision] = useState(0)
  const news = useAPI<News>('/news', revision)

  const allFeeds = news.data?.feeds ?? []
  const feeds = new Map(allFeeds.filter(feed => filter === 'all' || filter === feed.group).map(feed => [feed.id, feed]))
  const items = news.data?.items.filter(item => feeds.has(item.feedId)) ?? []
  const delayed = [...feeds.values()].filter(feed => feed.status !== 'current')

  return <section className="news-feed stack" aria-label="Latest news">
    <Publishers feeds={allFeeds} managedFeeds={managedFeeds} ingestedEvents={ingestedEvents} onUpdated={onUpdated}/>
    {news.loading ? <WaitProgress label="Loading headlines…"/>
      : !news.data ? <div className="stack">
        <Empty error>Could not load headlines.</Empty>
        <button className="plain-button" type="button" onClick={() => { setRevision(value => value + 1) }}>Try again</button>
      </div> : <>
    <div className="news-filters" role="group" aria-label="Filter news">
      {(Object.keys(filters) as Filter[]).map(key => (
        <button key={key} type="button" className="plain-button" aria-pressed={key === filter} onClick={() => {
          setFilter(key)
          setLimit(pageSize)
        }}>{filters[key]}</button>
      ))}
    </div>
    {delayed.length > 0 && <p className="news-status" role="status">Feed updates delayed for {delayed.map(feed => feed.label).join(', ')}.</p>}
    {items.length > 0 ? <ol className="news-list">
      {items.slice(0, limit).map(item => (
        <li key={item.url}>
          <a className="news-row" href={item.url} target="_blank" rel="noreferrer">
            <span className="news-byline">
              <strong>{feeds.get(item.feedId)?.label}</strong>
              <time dateTime={item.publishedAt}>{date(item.publishedAt)}</time>
            </span>
            <span className="news-title">{item.title}</span>
            <ArrowUpRight size={17} aria-hidden="true"/>
          </a>
        </li>
      ))}
    </ol> : <Empty>{delayed.length > 0 ? 'News is temporarily unavailable.' : 'No articles are available yet.'}</Empty>}
    {items.length > limit && <button className="plain-button" type="button" onClick={() => {
      setLimit(value => value + pageSize)
    }}>Show more</button>}
    </>}
  </section>
}
