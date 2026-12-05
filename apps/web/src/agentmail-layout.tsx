import { useState } from 'react'
import { ArrowRight, ArrowUpRight, AtSign, Copy, Newspaper, Radio, Wallet } from 'lucide-react'
import { ActionSwapCascadeText } from './craftwork/components/motion/action-swap-cascade'
import './agentmail-layout.css'

type WatchSource = {id: string; title: string; caption: string; status?: string; href: string}
type AgentMailLayoutProps = {sources: WatchSource[]; activityHref: string}

const icons: Partial<Record<string, typeof Wallet>> = {wallets: Wallet, x: AtSign, news: Newspaper}

export default function AgentMailLayout({sources, activityHref}: AgentMailLayoutProps) {
  const [selectedId, setSelectedId] = useState<string>()
  const [copyState, setCopyState] = useState<{id: string; label: string}>()
  const selected = sources.find(source => source.id === selectedId) ??
    sources.find(source => source.status && source.status !== 'None set up') ?? sources.at(0)

  async function copy(source: WatchSource) {
    try {
      await navigator.clipboard.writeText(new URL(source.href, location.href).href)
      setCopyState({id: source.id, label: 'Copied'})
    } catch {
      setCopyState({id: source.id, label: 'Copy failed'})
    }
  }

  return <section className="am-watch" aria-labelledby="am-watch-title">
    <div className="am-heading">
      <h1 id="am-watch-title">Signal inbox</h1>
      <a href={activityHref}>View activity <ArrowUpRight size={17} aria-hidden="true"/></a>
    </div>
    <div className="am-board">
      <section className="am-rail" aria-labelledby="am-sources">
        <h2 id="am-sources">Sources</h2>
        <ul>
          {sources.map(source => {
            const SourceIcon = icons[source.id] ?? Radio
            return <li key={source.id}>
              <button type="button" aria-pressed={selected?.id === source.id} aria-controls="am-inspector"
                onClick={() => { setSelectedId(source.id); }}>
                <SourceIcon size={20} strokeWidth={1.6} aria-hidden="true"/>
                <span>{source.title}</span>
                <ArrowRight size={15} strokeWidth={1.6} aria-hidden="true" className="am-select-arrow"/>
              </button>
            </li>
          })}
        </ul>
      </section>
      <section className="am-inspector" id="am-inspector" aria-label="Source details">
        {selected ? <>
          <div className="am-inspector-copy">
            {selected.status && <div className="am-status">{selected.status}</div>}
            <h2>{selected.title}</h2>
            <p>{selected.caption}</p>
          </div>
          <div className="am-inspector-actions">
            <a className="am-open" href={selected.href}>Open source <ArrowUpRight size={16} aria-hidden="true"/></a>
            <button type="button" className="am-copy" onClick={() => void copy(selected)}>
              <Copy size={15} aria-hidden="true"/>
              <span aria-live="polite">
                <ActionSwapCascadeText value={copyState?.id === selected.id ? copyState.label : 'Copy link'} className="am-cascade">
                  {copyState?.id === selected.id ? copyState.label : 'Copy link'}
                </ActionSwapCascadeText>
              </span>
            </button>
          </div>
        </> : <p>No sources available.</p>}
      </section>
    </div>
  </section>
}
