import { ArrowDown, ArrowUpRight, AtSign, ListChecks, Rss, Wallet } from 'lucide-react'
import './heron-layout.css'

type WatchSource = {
  id: string
  title: string
  caption: string
  status?: string
  href: string
}

type HeronLayoutProps = {
  sources: WatchSource[]
  activityHref: string
}

const sourceIcons: Partial<Record<string, typeof Wallet>> = {wallets: Wallet, x: AtSign, news: Rss}

export default function HeronLayout({sources, activityHref}: HeronLayoutProps) {
  return (
    <section className="heron-watch" aria-labelledby="heron-title">
      <div className="heron-heading">
        <h1 id="heron-title">Signal monitoring</h1>
        <p>Manage what Kantora watches and trace the checks that follow.</p>
      </div>

      <div className="heron-route">
        <div className="heron-inputs">
          <h2>Watch sources</h2>
          <ul className="heron-source-list">
            {sources.map(source => {
              const Icon = sourceIcons[source.id] ?? Rss
              return (
                <li key={source.id}>
                  <a className="heron-source" href={source.href}>
                    <span className="heron-source-icon"><Icon size={20} aria-hidden="true"/></span>
                    <span className="heron-source-text">
                      <strong>{source.title}</strong>
                      <span>{source.caption}</span>
                      {source.status && <span className="heron-status">{source.status}</span>}
                    </span>
                    <ArrowUpRight size={17} className="heron-source-arrow" aria-hidden="true"/>
                  </a>
                  <span className="heron-branch" aria-hidden="true"/>
                </li>
              )
            })}
          </ul>
        </div>

        <div className="heron-output">
          <ArrowDown size={18} className="heron-mobile-branch" aria-hidden="true"/>
          <span className="heron-output-rail" aria-hidden="true"/>
          <a className="heron-activity" href={activityHref}>
            <span className="heron-activity-symbol"><ListChecks size={29} strokeWidth={1.5} aria-hidden="true"/></span>
            <span className="heron-activity-text">
              <strong>Review activity</strong>
              <span>Follow signals through their checks and outcomes.</span>
            </span>
            <ArrowUpRight size={21} className="heron-activity-arrow" aria-hidden="true"/>
          </a>
        </div>
      </div>
    </section>
  )
}
