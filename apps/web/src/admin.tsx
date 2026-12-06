import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUpRight, LockKeyhole } from 'lucide-react'
import { AdminSources } from './admin-sources'
import { State, useAPI } from './api'
import { WaitProgress } from './progress'
import { Empty, Fields, PrimaryNav, SkipLink } from './ui-primitives'
import { groupKeys, SystemStatusStrip, type Health } from './watch-data'
import './live.css'
import './tune-preview.css'

const sessionPath = '/api/owner/session'
const sections = {trading: 'Trading', wallets: 'Wallets', x: 'X', news: 'Research feeds'}
const getSection = (): keyof typeof sections => groupKeys.find(key => '#/' + key === window.location.hash) ?? 'trading'

function Trading() {
  const health = useAPI<Health>('/health')
  return <State result={health}>{data => {
    const {worker} = data
    const trader = worker.modules?.trader
    const tradingStatus = worker.paused ? 'Paused' : !worker.running ? 'Worker stopped'
      : !trader ? 'Awaiting first cycle' : trader.details?.tradingConfigured ? (trader.state === 'degraded' ? 'Degraded' : 'Active') : 'Not configured'
    return <div className="stack">
      <SystemStatusStrip health={data}/>
      <Fields items={[
        ['Execution network', 'Hedera Testnet'],
        ['Execution venue', 'SaucerSwap'],
        ['Autonomous trader', tradingStatus],
        ['Trading account', trader?.details?.accountId ?? 'Unassigned'],
        ['Recorded decisions', trader?.details?.recordedDecisions ?? 'Awaiting first cycle'],
        ['Research offers', worker.modules?.research?.details?.x402Ready ? 'Publishing' : 'Unavailable'],
      ]}/>
      <a className="external workspace-link" href="/#/activity/trades">View trade outcomes<ArrowUpRight size={16} aria-hidden="true"/></a>
    </div>
  }}</State>
}

function Admin() {
  const [section, setSection] = useState(getSection)
  const [session, setSession] = useState<'checking' | 'signed-out' | 'signed-in'>('checking')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const passwordInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const sync = () => { setSection(getSection()) }
    window.addEventListener('hashchange', sync)
    return () => { window.removeEventListener('hashchange', sync) }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void fetch(sessionPath, {signal: controller.signal}).then(response => {
      if (!controller.signal.aborted) setSession(response.ok ? 'signed-in' : 'signed-out')
    }).catch(() => {
      if (!controller.signal.aborted) {
        setError('Could not check the admin session.')
        setSession('signed-out')
      }
    })
    return () => { controller.abort() }
  }, [])

  async function signIn(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const input = passwordInput.current
    if (!input) return
    setPending(true)
    setError('')
    try {
      const response = await fetch(sessionPath, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Kantora-Admin': '1'},
        body: JSON.stringify({password: input.value}),
        redirect: 'error',
      })
      input.value = ''
      if (response.ok) setSession('signed-in')
      else {
        const problem = await response.json() as {message?: string}
        setError(problem.message ?? 'Could not sign in.')
        input.focus()
      }
    } catch {
      setError('Could not sign in. Try again.')
    } finally {
      setPending(false)
    }
  }

  async function signOut() {
    setPending(true)
    setError('')
    try {
      const response = await fetch(sessionPath, {
        method: 'DELETE', headers: {'X-Kantora-Admin': '1'}, redirect: 'error',
      })
      if (!response.ok) throw new Error('Could not sign out.')
      setSession('signed-out')
    } catch {
      setError('Could not sign out. Try again.')
    } finally {
      setPending(false)
    }
  }

  return <>
    <SkipLink/>
    <header><div className="frame header admin-header">
      <a className="brand" href="/#/about" aria-label="About Kantora"><img className="brand-mark" src="/mark.svg" width="34" height="34" alt=""/>Kantora</a><span className="admin-label">Admin</span>
      <a className="workspace-link" href="/">Public site<ArrowUpRight size={16} aria-hidden="true"/></a>
    </div></header>
    <main className={session === 'signed-in' ? 'frame admin-main' : 'frame admin-main admin-entry'} id="content" tabIndex={-1}>
      {session === 'checking' ? <WaitProgress label="Checking admin session…"/>
        : session === 'signed-out' ? <section className="admin-login" aria-labelledby="admin-login-title">
          <h1 id="admin-login-title">Admin sign-in</h1>
          <p>Manage Kantora’s research sources and testnet Trader.</p>
          <form className="setup-form" onSubmit={event => { void signIn(event) }}>
            <label>Password
              <input ref={passwordInput} name="password" type="password" autoComplete="current-password" required/>
            </label>
            {error && <Empty error>{error}</Empty>}
            <button type="submit" className="solid-button" disabled={pending}>
              <LockKeyhole size={16} aria-hidden="true"/>{pending ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        </section> : <>
          <div className="admin-toolbar">
            <PrimaryNav label="Admin navigation" items={(Object.keys(sections) as (keyof typeof sections)[]).map(key => ({
              href: '#/' + key, label: sections[key], active: key === section,
            }))}/>
            <button className="plain-button" type="button" disabled={pending} onClick={() => { void signOut() }}>Sign out</button>
          </div>
          {error && <Empty error>{error}</Empty>}
          <h1>{sections[section]}</h1>
          {section === 'trading' ? <Trading/> : <AdminSources group={section} key={section}/>}
        </>}
    </main>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<Admin/>)
