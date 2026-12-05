import { lazy, Suspense, useState } from 'react'
import { WaitProgress } from './progress'
import './component-lab.css'

const Finance = lazy(() => import('./lab-finance'))
const Motion = lazy(() => import('./lab-motion'))

export default function ComponentLab() {
  const [section, setSection] = useState<'motion' | 'market'>('motion')
  return <section className="component-lab" aria-label="Component experiments">
    <h1>Component lab</h1>
    <div className="component-lab-nav">
      <div className="component-lab-actions" aria-label="Experiments">
        <button type="button" className={section === 'motion' ? 'solid-button' : 'plain-button'} aria-pressed={section === 'motion'} onClick={() => { setSection('motion'); }}>Interaction</button>
        <button type="button" className={section === 'market' ? 'solid-button' : 'plain-button'} aria-pressed={section === 'market'} onClick={() => { setSection('market'); }}>Market sandbox</button>
      </div>
    </div>
    <div className="component-lab-view" key={section}>
      <Suspense fallback={<WaitProgress label="Loading experiment…"/>}>
        {section === 'motion' ? <Motion/> : <Finance/>}
      </Suspense>
    </div>
  </section>
}
