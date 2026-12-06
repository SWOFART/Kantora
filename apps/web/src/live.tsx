import { lazy, Suspense, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft } from 'lucide-react'
import { Empty, External, PrimaryNav, SkipLink } from './ui-primitives'
import { TradeDetail, TradeHistory } from './trade-history'
import { ResearchView } from './research-view'
import { AboutView } from './about-view'
import { AgentsView } from './agents-view'
import { groupKeys, groups } from './watch-data'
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
const referenceLayouts = {
  clipo: lazy(() => import('./clipo-layout')),
  heron: lazy(() => import('./heron-layout')),
  agentmail: lazy(() => import('./agentmail-layout')),
}
const ReferenceLayout = previewMode === 'clipo' || previewMode === 'heron' || previewMode === 'agentmail'
  ? referenceLayouts[previewMode] : undefined

if (gridPreview) document.documentElement.dataset.experiment = 'grid'
if (photoPreview) document.documentElement.dataset.experiment = 'photo'
if (tunedPreview) {
  const nav = defaultView ? 'boxed' : previewParams.get('nav')
  document.documentElement.dataset.tune = '1'
  document.documentElement.dataset.nav = nav === 'boxed' || nav === 'minimal' ? nav : 'underline'
  document.documentElement.dataset.tone = defaultView || previewParams.get('tone') === 'dark' ? 'dark' : 'light'
}


function getRoute(): [string, string | undefined] {
  const [route, id] = location.hash.slice(2).split('/');
  return [route || 'about', id];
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
  const isActivity = route === 'activity' || route === 'decisions'
  const isAbout = route === 'about'
  const isAgents = route === 'agents'
  const isResearch = route === 'research'
  const agentEnsName = isAgents && id ? safeDecode(id) : undefined
  const archived = ['watch', 'news', 'events'].includes(route) || (route === 'activity' && id === 'events')
  const detail = route === 'decisions' && id
  const missingGridPage = gridPreview && !isActivity && !isAbout && !isAgents && !isResearch && !archived
  const shaderHome = shaderPreview && (isAbout || archived)
  const labHome = componentLabPreview && (isAbout || archived)
  const PreviewLayout = isAbout || archived ? ReferenceLayout : undefined
  const showAtmosphere = isAbout && !PreviewLayout
  const mainClass = [
    'frame',
    isAbout && 'about-home',
    !isAbout && 'public-workspace',
    photoPreview && showAtmosphere && 'photo-home',
    tunedPreview && showAtmosphere && 'tuned-home',
  ].filter(Boolean).join(' ')
  const title = archived ? 'Research workspace'
    : detail ? 'Trader decision'
    : isAgents ? 'Research identity'
    : isActivity ? 'Decision proof'
    : isResearch ? 'Paid signals' : 'Kantora'
  return <>
    <SkipLink/>
    <header><div className="frame header public-header">
      <a className="brand" href="#/about" aria-label="About Kantora" aria-current={isAbout ? 'page' : undefined}>{gridPreview && !defaultView
        ? <Suspense fallback={<img src="/mark.svg" width="36" height="36" alt=""/>}><GridMark/></Suspense>
        : <img className="brand-mark" src="/mark.svg" width="34" height="34" alt=""/>}Kantora</a>
      <PrimaryNav items={[
        {href: '#/activity', label: 'Proof', active: isActivity && !archived},
        {href: '#/research', label: 'Signals', active: isResearch},
        {href: '#/agents/research.kantora.eth', label: 'Research identity', active: isAgents},
      ]}/>
      <a className="workspace-link" href="/operator">Operator</a>
    </div></header>
    <main className={mainClass} id="content" tabIndex={-1}>
      {photoPreview && showAtmosphere && <div className="photo-backdrop" aria-hidden="true">
        <img src="/kantora-watch-coast.webp" alt="" fetchPriority="high"/>
      </div>}
      {detail && <a className="back" href="#/activity"><ArrowLeft size={15} aria-hidden="true"/>Decision proof</a>}
      {gridPreview && showAtmosphere && !tunedPreview && <Suspense fallback={null}><GridAtmosphere/></Suspense>}
      {tunedPreview && showAtmosphere && shaderSetting && shaderSetting !== 'off' &&
        <Suspense fallback={null}><TuneAtmosphere defaultView={defaultView}/></Suspense>}
      {!missingGridPage && !shaderHome && !labHome && !isAbout && !PreviewLayout && <h1>{title}</h1>}
      <div className="content" key={route + '/' + (id ?? '')}>
        {PreviewLayout ? <Suspense fallback={<WaitProgress label="Loading layout…"/>}>
          <PreviewLayout activityHref="#/activity" sources={groupKeys.map(key => ({
            id: key, title: groups[key].title, caption: groups[key].caption, href: '/operator#/sources/' + key,
          }))}/>
        </Suspense> : labHome ? <Suspense fallback={<WaitProgress label="Loading lab…"/>}><ComponentLab/></Suspense>
          : shaderHome ? <Suspense fallback={<WaitProgress label="Loading backgrounds…"/>}>
          <ShaderLab><AboutView/></ShaderLab>
        </Suspense>
          : missingGridPage ? <Suspense fallback={<WaitProgress label="Loading…"/>}><GridNotFound/></Suspense>
          : archived ? <Empty>Source activity and decision logs are in the <a href="/operator">operator workspace</a>.</Empty>
          : detail ? <TradeDetail id={encodeURIComponent(safeDecode(detail))}/>
          : isAbout ? <AboutView/>
          : isAgents ? <AgentsView initialEnsName={agentEnsName}/>
          : isActivity ? <section className="stack" aria-label="Public testnet evidence">
            <p className="section-description">Open a confirmed swap to see Trader’s assessment, the Treasury check and the settlement receipt.</p>
            <div className="offer-actions">
              <External url="https://github.com/SWOFART/Kantora/blob/main/FEEDBACK.md#live-ethereum-sepolia-verification-evidence-chainid-11155111">Uniswap Treasury authorization test</External>
            </div>
            <TradeHistory/>
          </section> : isResearch ? <ResearchView/> : <Empty>Page not found.</Empty>}
      </div>
    </main>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App/>)
