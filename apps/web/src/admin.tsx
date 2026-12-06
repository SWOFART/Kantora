import { useEffect, useRef, useState, type ReactNode, type SubmitEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUpRight, LockKeyhole } from 'lucide-react'
import { AdminSources } from './admin-sources'
import { State, useAPI } from './api'
import { WaitProgress } from './progress'
import { Empty, Fields, PrimaryNav, SkipLink } from './ui-primitives'
import {
  assetMeta,
  baseUnitsToDecimalInput,
  decimalInputToBaseUnits,
  formatBaseUnits,
  networkName,
  SystemStatusStrip,
  type Group,
  type Health,
} from './watch-data'
import './live.css'
import './tune-preview.css'

const sessionPath = '/api/owner/session'
const sections = {trading: 'Trader & Limits', sources: 'Sources & Posts'} as const
type AdminSection = keyof typeof sections

function parseAdminRoute(): { section: AdminSection; sourceGroup: Group } {
  const hash = window.location.hash
  if (hash === '#/sources/x' || hash === '#/x') return { section: 'sources', sourceGroup: 'x' }
  if (hash === '#/sources/news' || hash === '#/news') return { section: 'sources', sourceGroup: 'news' }
  if (hash.startsWith('#/sources') || hash === '#/wallets') return { section: 'sources', sourceGroup: 'wallets' }
  return { section: 'trading', sourceGroup: 'wallets' }
}

interface TreasuryBudgetSummary {
  asset: string
  confirmedBalanceBaseUnits: string
  feeReserveBaseUnits: string
  perActionLimitBaseUnits: string
  dailyLimitBaseUnits: string
  reservedBaseUnits: string
  spentTodayBaseUnits: string
}

interface TreasuryScopeSummary {
  network: string
  payer: string
  operatorPaused: boolean
  budgets: TreasuryBudgetSummary[]
}

interface OwnerTraderVenue {
  venue: string
  network: string
  configured: boolean
  payer: string | null
  routerId?: string
  hcsTopicId?: string | null
  routerAddress?: string | null
  hookAddress?: string | null
  hookExplorerUrl?: string | null
  poolId?: string | null
  treasurySigner?: string | null
}

interface OwnerTraderStatus {
  paused: boolean
  workerRunning: boolean
  venues: OwnerTraderVenue[]
  agents: { ensName: string; role: string; accountId: string | null; evmAddress: string | null; hcs14Uaid: string }[]
  scopes: TreasuryScopeSummary[]
}

function readAdminError(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && 'message' in body) {
    const msg = (body as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim().length > 0) return msg
  }
  return fallback
}

function BudgetLimitEditor({
  network,
  payer,
  budget,
  onSaved,
}: {
  network: string
  payer: string
  budget: TreasuryBudgetSummary
  onSaved: () => void
}) {
  const meta = assetMeta(budget.asset)
  const [editing, setEditing] = useState(false)
  const [perAction, setPerAction] = useState(() => baseUnitsToDecimalInput(budget.perActionLimitBaseUnits, budget.asset))
  const [daily, setDaily] = useState(() => baseUnitsToDecimalInput(budget.dailyLimitBaseUnits, budget.asset))
  const [feeReserve, setFeeReserve] = useState(() => baseUnitsToDecimalInput(budget.feeReserveBaseUnits, budget.asset))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const perActionBaseUnits = decimalInputToBaseUnits(perAction, budget.asset)
    const dailyBaseUnits = decimalInputToBaseUnits(daily, budget.asset)
    const feeReserveBaseUnits = decimalInputToBaseUnits(feeReserve, budget.asset)
    if (perActionBaseUnits === null || dailyBaseUnits === null || feeReserveBaseUnits === null) {
      setError(`Enter a valid ${meta.symbol} amount (up to ${String(meta.decimals)} decimal places).`)
      return
    }
    setSaving(true)
    setError('')
    try {
      const response = await fetch('/api/owner/trader/limits', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Kantora-Admin': '1' },
        redirect: 'error',
        body: JSON.stringify({
          network,
          payer,
          asset: budget.asset,
          perActionLimitBaseUnits: perActionBaseUnits,
          dailyLimitBaseUnits: dailyBaseUnits,
          feeReserveBaseUnits,
        }),
      })
      const body: unknown = await response.json().catch(() => null)
      if (!response.ok) {
        setError(readAdminError(body, 'Could not update Treasury limits.'))
        return
      }
      setEditing(false)
      onSaved()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setSaving(false)
    }
  }

  return <div className="admin-budget-card">
    <Fields items={[
      ['Asset', meta.symbol !== budget.asset ? `${meta.symbol} (${budget.asset})` : meta.symbol],
      ['Confirmed balance', formatBaseUnits(budget.confirmedBalanceBaseUnits, budget.asset)],
      ['Spent today / Reserved', `${formatBaseUnits(budget.spentTodayBaseUnits, budget.asset)} / ${formatBaseUnits(budget.reservedBaseUnits, budget.asset)}`],
      ['Per-action limit', formatBaseUnits(budget.perActionLimitBaseUnits, budget.asset)],
      ['Daily limit', formatBaseUnits(budget.dailyLimitBaseUnits, budget.asset)],
      ['Fee reserve', formatBaseUnits(budget.feeReserveBaseUnits, budget.asset)],
    ]}/>
    <div className="admin-budget-actions">
      <button type="button" className="plain-button" onClick={() => {
        setPerAction(baseUnitsToDecimalInput(budget.perActionLimitBaseUnits, budget.asset))
        setDaily(baseUnitsToDecimalInput(budget.dailyLimitBaseUnits, budget.asset))
        setFeeReserve(baseUnitsToDecimalInput(budget.feeReserveBaseUnits, budget.asset))
        setError('')
        setEditing(prev => !prev)
      }}>{editing ? 'Cancel' : `Edit ${meta.symbol} limits`}</button>
    </div>
    {editing && <div className="setup-panel">
      <form className="setup-form" onSubmit={event => { void save(event) }}>
        <div className="inline-row">
          <label>
            Per-action limit ({meta.symbol})
            <input value={perAction} onChange={e => { setPerAction(e.target.value) }} pattern="\d+(?:\.\d+)?" required/>
          </label>
          <label>
            Daily limit ({meta.symbol})
            <input value={daily} onChange={e => { setDaily(e.target.value) }} pattern="\d+(?:\.\d+)?" required/>
          </label>
        </div>
        <label>
          Fee reserve ({meta.symbol})
          <input value={feeReserve} onChange={e => { setFeeReserve(e.target.value) }} pattern="\d+(?:\.\d+)?" required/>
        </label>
        {error && <Empty error>{error}</Empty>}
        <div className="setup-actions">
          <button type="submit" className="solid-button" disabled={saving}>
            {saving ? 'Saving…' : 'Save Treasury limits'}
          </button>
        </div>
      </form>
    </div>}
  </div>
}

function Trading() {
  const [revision, setRevision] = useState(0)
  const [togglePending, setTogglePending] = useState(false)
  const [controlError, setControlError] = useState('')
  const health = useAPI<Health>('/health', revision)
  const traderApi = useAPI<OwnerTraderStatus>('/owner/trader', revision)

  async function togglePause(nextPaused: boolean) {
    if (togglePending) return
    setTogglePending(true)
    setControlError('')
    try {
      const response = await fetch('/api/owner/trader/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kantora-Admin': '1' },
        redirect: 'error',
        body: JSON.stringify({ paused: nextPaused }),
      })
      const body: unknown = await response.json().catch(() => null)
      if (!response.ok) {
        setControlError(readAdminError(body, 'Could not update Trader pause state.'))
        return
      }
      setRevision(v => v + 1)
    } catch {
      setControlError('Could not reach the server.')
    } finally {
      setTogglePending(false)
    }
  }

  return <State result={health}>{data => {
    const {worker} = data
    const trader = worker.modules?.trader
    const paused = traderApi.data?.paused ?? Boolean(worker.paused)
    const configuredVenues = traderApi.data?.venues.filter(v => v.configured).map(v => `${v.venue} (${networkName(v.network)})`) ?? []
    const tradingStatus = paused ? 'Paused by operator' : !worker.running ? 'Worker stopped'
      : !trader ? 'Awaiting first cycle' : trader.details?.tradingConfigured
        ? (trader.state === 'degraded' ? 'Degraded' : `Active · ${configuredVenues.join(' + ') || 'configured'}`)
        : 'Standby (configure runtime keys)'

    return <div className="stack">
      <SystemStatusStrip health={data}/>
      <section className="source-setup admin-control-bar" aria-label="Trader control">
        <div className="admin-control-meta">
          <strong>Autonomous Trader</strong>
          <small className="policy-muted">{tradingStatus} · Recorded decisions: {String(trader?.details?.recordedDecisions ?? 0)}</small>
        </div>
        <button
          type="button"
          className={paused ? 'solid-button' : 'plain-button'}
          disabled={togglePending}
          onClick={() => { void togglePause(!paused) }}
        >
          {togglePending ? 'Updating…' : paused ? 'Resume Trader' : 'Pause Trader'}
        </button>
      </section>
      {controlError && <Empty error>{controlError}</Empty>}
      {traderApi.error && <Empty error>{traderApi.error}</Empty>}

      {traderApi.data?.venues.map(venue => (
        <section key={`${venue.venue}:${venue.network}`} className="source-setup" aria-label={venue.venue}>
          <Fields items={[
            ['Venue', venue.venue === 'uniswap-v4' ? 'Uniswap v4' : 'SaucerSwap V2'],
            ['Network', networkName(venue.network)],
            ['Runtime status', venue.configured ? 'Configured & active' : 'Standby'],
            ['Trader payer', venue.payer ?? 'Unassigned'],
            ...(venue.routerId ? [['SaucerSwap router', venue.routerId] as [string, string]] : []),
            ...(venue.routerAddress ? [['UniversalRouter', venue.routerAddress] as [string, string]] : []),
            ...(venue.hookAddress ? [[
              'Treasury Gate Hook',
              venue.hookExplorerUrl
                ? <a className="external" href={venue.hookExplorerUrl} target="_blank" rel="noreferrer">{venue.hookAddress}<ArrowUpRight size={14} aria-hidden="true"/></a>
                : venue.hookAddress,
            ] as [string, ReactNode]] : []),
            ...(venue.treasurySigner ? [['Treasury EIP-191 signer', venue.treasurySigner] as [string, string]] : []),
            ...(venue.hcsTopicId ? [['HCS attestation topic', venue.hcsTopicId] as [string, string]] : []),
          ]}/>
        </section>
      ))}

      {traderApi.data && (
        <section className="stack" aria-label="Treasury budgets and limits">
          <h2>Treasury Limits</h2>
          {traderApi.data.scopes.length === 0 && (
            <Empty>Treasury scope will initialize automatically on the first live Trader cycle.</Empty>
          )}
          {traderApi.data.scopes.map(scope => (
            <section key={`${scope.network}:${scope.payer}`} className="source-setup">
              <div className="source-setup-bar">
                <strong>{networkName(scope.network)} · {scope.payer}</strong>
                <span className="policy-muted">{scope.operatorPaused ? 'Paused' : 'Active'}</span>
              </div>
              {scope.budgets.map(budget => (
                <BudgetLimitEditor
                  key={budget.asset}
                  network={scope.network}
                  payer={scope.payer}
                  budget={budget}
                  onSaved={() => { setRevision(v => v + 1) }}
                />
              ))}
            </section>
          ))}
        </section>
      )}

      {traderApi.data && traderApi.data.agents.length > 0 && (
        <section className="source-setup" aria-label="Agent mesh bindings">
          <Fields items={traderApi.data.agents.map(agent => [
            `${agent.role} (${agent.ensName})`,
            <a key={agent.ensName} href={'/#/agents/' + encodeURIComponent(agent.ensName)}>
              {agent.accountId ?? agent.evmAddress ?? agent.ensName}
            </a>,
          ])}/>
        </section>
      )}

      <div className="offer-actions">
        <a className="external workspace-link" href="/#/activity">View Trader decisions<ArrowUpRight size={16} aria-hidden="true"/></a>
        <a className="external workspace-link" href="/llms.txt">Agent API (/llms.txt)<ArrowUpRight size={16} aria-hidden="true"/></a>
      </div>
    </div>
  }}</State>
}

function Admin() {
  const [{ section, sourceGroup }, setAdminRoute] = useState(parseAdminRoute)
  const [session, setSession] = useState<'checking' | 'signed-out' | 'signed-in'>('checking')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const passwordInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const sync = () => { setAdminRoute(parseAdminRoute()) }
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
            <PrimaryNav label="Admin navigation" items={(Object.keys(sections) as AdminSection[]).map(key => ({
              href: '#/' + key, label: sections[key], active: key === section,
            }))}/>
            <button className="plain-button" type="button" disabled={pending} onClick={() => { void signOut() }}>Sign out</button>
          </div>
          {error && <Empty error>{error}</Empty>}
          <h1>{sections[section]}</h1>
          {section === 'trading' ? <Trading/> : <AdminSources group={sourceGroup} key={sourceGroup}/>}
        </>}
    </main>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<Admin/>)
