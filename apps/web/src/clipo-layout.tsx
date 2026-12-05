import { ArrowDownRight, ArrowUpRight, AtSign, Newspaper, Radio, Wallet } from 'lucide-react'
import './clipo-layout.css'

type WatchSource = {
  id: string
  title: string
  caption: string
  status?: string
  href: string
}

type ClipoLayoutProps = {
  sources: WatchSource[]
  activityHref: string
}

const sourceIcons: Record<string, typeof Wallet> = {
  wallets: Wallet,
  x: AtSign,
  news: Newspaper,
}

export default function ClipoLayout({sources, activityHref}: ClipoLayoutProps) {
  return (
    <section className="clipo-watch" aria-labelledby="clipo-watch-title">
      <div className="clipo-watch__intro">
        <h1 id="clipo-watch-title">
          Watch the <span>signal.</span>
        </h1>
        <a className="clipo-watch__activity" href={activityHref}>
          View activity <ArrowUpRight size={17} aria-hidden="true"/>
        </a>
      </div>
      <div className="clipo-watch__canvas">
        <div className="clipo-watch__canvas-header">
          <h2>Sources</h2>
          <ArrowDownRight size={23} strokeWidth={1.5} aria-hidden="true"/>
        </div>
        <ul className="clipo-watch__sources">
          {sources.map(source => {
            const Icon = sourceIcons[source.id] ?? Radio
            return (
              <li key={source.id}>
                <a className="clipo-watch__source" href={source.href}>
                  <span className="clipo-watch__icon"><Icon size={20} strokeWidth={1.6} aria-hidden="true"/></span>
                  <span className="clipo-watch__source-copy">
                    <strong>{source.title}</strong>
                    <span>{source.caption}</span>
                  </span>
                  {source.status && <span className="clipo-watch__status">{source.status}</span>}
                  <ArrowUpRight className="clipo-watch__arrow" size={17} strokeWidth={1.6} aria-hidden="true"/>
                </a>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
