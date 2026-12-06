import { useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { useAPI } from './api'
import { WaitProgress } from './progress'
import { Empty, Expandable, Fields } from './ui-primitives'
import { date } from './watch-data'

const filters = {all: 'All', markets: 'Market news', protocols: 'Protocol updates'} as const
type Filter = keyof typeof filters
type News = {
  feeds: {id: string; label: string; group: Exclude<Filter, 'all'>; status: 'current' | 'unavailable' | 'stale'}[]
  items: {url: string; title: string; feedId: string; publishedAt: string}[]
}
const pageSize = 15

export function NewsView() {
  const [filter, setFilter] = useState<Filter>('all')
  const [limit, setLimit] = useState(pageSize)
  const [revision, setRevision] = useState(0)
  const news = useAPI<News>('/news', revision)

  if (news.loading) return <WaitProgress label="Loading news…"/>
  if (!news.data) return <div className="stack">
    <Empty error>Could not load news.</Empty>
    <button className="plain-button" type="button" onClick={() => { setRevision(value => value + 1) }}>Try again</button>
  </div>

  const feeds = new Map(news.data.feeds.filter(feed => filter === 'all' || filter === feed.group).map(feed => [feed.id, feed]))
  const items = news.data.items.filter(item => feeds.has(item.feedId))
  const delayed = [...feeds.values()].filter(feed => feed.status !== 'current')

  return <section className="news-feed stack" aria-label="Latest news">
    <Expandable title="Headline feed status">
      <Fields items={news.data.feeds.map(feed => [feed.label,
        feed.status === 'current' ? 'Receiving headlines' : feed.status === 'stale' ? 'Updates delayed' : 'Unavailable',
      ])}/>
    </Expandable>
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
  </section>
}
