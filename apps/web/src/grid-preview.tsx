import { useState } from 'react'
import { Copy, ArrowUpRight } from 'lucide-react'
import { ShaderBackground } from './craftwork/components/motion/shader-background'
import { SwipeableList } from './craftwork/components/motion/swipeable-list'
import { ActionSwapCascadeText } from './craftwork/components/motion/action-swap-cascade'
import { NotFoundGlitch } from './craftwork/components/motion/not-found/glitch'
import { Benday } from './craftwork/components/ui/benday'
import { InteractiveGridPattern } from './craftwork/components/ui/interactive-grid-pattern'
import './grid-preview.css'

const markBake = {grid: 17, maskMode: 'luma'} as const

export function GridMark() {
  const [active, setActive] = useState(false)
  return <span className="grid-mark" onPointerEnter={() => { setActive(true); }} onPointerLeave={() => { setActive(false); }}>
    <Benday src="/mark.svg" preset="ripple" size={36} state={active ? 'thinking' : 'idle'}
      bake={markBake} color="currentColor" aria-hidden="true"/>
  </span>
}

function supportsShader() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return gl !== null
  } catch {
    return false
  }
}

export function GridAtmosphere() {
  const [shaderAvailable] = useState(supportsShader)
  const dither = new URLSearchParams(location.search).get('shader') === 'dither'
  return <div className="grid-atmosphere" data-shader={dither ? 'dither' : 'dots'} aria-hidden="true">
    {shaderAvailable && (dither
      ? <ShaderBackground variant="dithering" colorBack="#e8e8e8" colorFront="#bcbcbc" size={3} speed={0.15} shape="ripple" type="4x4" className="grid-shader"/>
      : <ShaderBackground variant="dot-grid" colorBack="#e8e8e8" colorFill="#a4a4a4" size={0.15} gapX={13} gapY={13} shape="square" className="grid-shader"/>)}
    <InteractiveGridPattern width={24} height={24} squares={[48, 22]} viewBox="0 0 1152 528"
      preserveAspectRatio="xMidYMid slice" className="pointer-grid"/>
  </div>
}

export type HistoryRow = {id: string; href: string; title: string; detail?: string; status: string; time?: string; timestamp?: string}

export function GridHistory({rows}: {rows: HistoryRow[]}) {
  const [copyState, setCopyState] = useState<{id: string; label: string}>()
  async function copy(row: HistoryRow) {
    try {
      await navigator.clipboard.writeText(new URL(row.href, location.href).href)
      setCopyState({id: row.id, label: 'Copied'})
    } catch {
      setCopyState({id: row.id, label: 'Copy failed'})
    }
  }
  return <section className="grid-activity" aria-label="Activity history">
    <div className="grid-history-header" aria-hidden="true"><span>Signal</span><span>Result / Seen</span><span>Link</span></div>
    <SwipeableList actionWidth={62} classNames={{
    root: 'grid-history', item: 'grid-history-item', rail: 'grid-history-rail',
    action: 'grid-history-swipe', surface: 'grid-history-surface',
  }} items={rows.map(row => {
    const copyLabel = copyState?.id === row.id ? copyState.label : 'Copy link'
    return {
      id: row.id,
      rightActions: [{id: 'copy', label: 'Copy link', icon: <Copy size={17}/>, onClick: () => void copy(row)}],
      content: <div className="grid-history-row">
        <a href={row.href} className="grid-history-link">
          <div className="activity-copy"><strong>{row.title}</strong>{row.detail && <small>{row.detail}</small>}</div>
          <div className="activity-status"><span>{row.status}</span>
            {row.time && <time dateTime={row.timestamp}>{row.time}</time>}</div>
          <ArrowUpRight size={17} aria-hidden="true"/>
        </a>
        <button className="grid-copy" type="button" aria-label={copyLabel} onClick={() => void copy(row)}>
          <Copy size={15} aria-hidden="true"/>
          <span aria-live="polite"><ActionSwapCascadeText value={copyLabel} className="cascade-label">{copyLabel}</ActionSwapCascadeText></span>
        </button>
      </div>,
    }
  })}/>
  </section>
}

export function GridNotFound() {
  return <NotFoundGlitch className="grid-not-found" title="Page not found" description=""
    homeHref="#/watch" homeLabel="Watch" browseHref="#/activity" browseLabel="Activity"/>
}
