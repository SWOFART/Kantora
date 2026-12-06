import { useEffect, useRef, useState, type ReactNode, type SubmitEvent } from 'react'
import { createRoot } from 'react-dom/client'
import type { EventFeedResponse } from '../../../packages/contracts/src/event-decision-reads.mts'
import {
  maxWorkerIntervalMs,
  minWorkerIntervalMs,
  type WorkerLoopName,
  type WorkerLoopScheduleRead,
} from '../../../packages/contracts/src/worker-schedule.mts'
import {
  ArrowDownUp, ArrowLeft, ArrowRight, ArrowUpRight, BookUser, CalendarClock, CandlestickChart, Check, ChevronDown, Coins,
  Copy, Database, LayoutDashboard, LockKeyhole, Pause, Play, ReceiptText, ScanSearch, ShieldCheck, Vault, Wallet,
} from 'lucide-react'
import { AdminSources } from './admin-sources'
import { State, useAPI } from './api'
import { WaitProgress } from './progress'
import { TradeDetail, TradeHistory } from './trade-history'
import { Empty, Expandable, External, Fields, SkipLink } from './ui-primitives'
import {
  assetMeta,
  baseUnitsToDecimalInput,
  date,
  decimalInputToBaseUnits,
  formatBaseUnits,
  networkName,
  type Group,
  type Health,
} from './watch-data'
import './live.css'
import './tune-preview.css'
import './admin.css'

const sessionPath = '/api/owner/session'
const loopTimestamp = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const loopTimeZone = loopTimestamp.resolvedOptions().timeZone
const loopProfiles = [
  {id: 'research', label: 'Research', icon: ScanSearch, action: 'Sources', href: '#/sources'},
  {id: 'trader', label: 'Trader', icon: CandlestickChart, action: 'Trading limits', href: '#/limits'},
  {id: 'treasury', label: 'Treasury', icon: Vault, action: 'Wallets', href: '#/wallets'},
] as const
const sections = {
  overview: {label: 'Overview', icon: LayoutDashboard},
  transactions: {label: 'Transactions', icon: ArrowDownUp},
  loops: {label: 'Schedules', icon: CalendarClock},
  wallets: {label: 'Wallets', icon: Wallet},
  limits: {label: 'Trading limits', icon: ShieldCheck},
  addresses: {label: 'Address book', icon: BookUser},
  research: {label: 'Signal deliveries', icon: ReceiptText},
  sources: {label: 'Sources', icon: Database},
} as const
type AdminSection = keyof typeof sections | 'review'
const navGroups = [
  {label: 'Operations', items: ['overview', 'loops']},
  {label: 'Trading', items: ['transactions', 'limits']},
  {label: 'Accounts', items: ['wallets', 'addresses']},
  {label: 'Research', items: ['research', 'sources']},
] as const

function decodeWallet(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return ''
  }
}

function parseAdminRoute(): {section: AdminSection; sourceGroup: Group; detailId?: string} {
  const [route, id] = window.location.hash.slice(2).split('/')
  if (route === 'x' || (route === 'sources' && id === 'x')) return { section: 'sources', sourceGroup: 'x' }
  if (route === 'news' || (route === 'sources' && id === 'news')) return { section: 'sources', sourceGroup: 'news' }
  if (route === 'trading') return { section: id ? 'transactions' : 'overview', sourceGroup: 'wallets', detailId: id }
  if (route === 'treasury') return { section: 'wallets', sourceGroup: 'wallets' }
  if (route === 'resources') return { section: 'research', sourceGroup: 'wallets' }
  if (route === 'schedules') return { section: 'loops', sourceGroup: 'wallets' }
  if (route === 'review') return { section: 'review', sourceGroup: 'wallets', detailId: id }
  if (Object.hasOwn(sections, route)) return { section: route as AdminSection, sourceGroup: 'wallets', detailId: id }
  return { section: 'overview', sourceGroup: 'wallets' }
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
  preview?: boolean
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

  const settings = [
    {label: 'Per-action limit', current: budget.perActionLimitBaseUnits, value: perAction, update: setPerAction},
    {label: 'Daily limit', current: budget.dailyLimitBaseUnits, value: daily, update: setDaily},
    {label: 'Fee reserve', current: budget.feeReserveBaseUnits, value: feeReserve, update: setFeeReserve},
  ]
  const changed = settings.some(({current, value}) => decimalInputToBaseUnits(value, budget.asset) !== current)

  return <section className="limit-config" aria-label={meta.symbol + ' configuration'}>
    <div className="limit-config-heading">
      <div>
        <h3>{meta.symbol} configuration</h3>
        <p>Balance <strong>{formatBaseUnits(budget.confirmedBalanceBaseUnits, budget.asset)}</strong>
          <span>Reserved <strong>{formatBaseUnits(budget.reservedBaseUnits, budget.asset)}</strong></span>
          <span>Spent today <strong>{formatBaseUnits(budget.spentTodayBaseUnits, budget.asset)}</strong></span>
        </p>
      </div>
      {!editing && <button type="button" className="plain-button" onClick={() => {
        setPerAction(baseUnitsToDecimalInput(budget.perActionLimitBaseUnits, budget.asset))
        setDaily(baseUnitsToDecimalInput(budget.dailyLimitBaseUnits, budget.asset))
        setFeeReserve(baseUnitsToDecimalInput(budget.feeReserveBaseUnits, budget.asset))
        setError('')
        setEditing(true)
      }}>Edit limits</button>}
    </div>
    {editing ? <form className="setup-form limit-form" onSubmit={event => { void save(event) }}>
      <fieldset disabled={saving} className="limit-fields">
        {settings.map(({label, value, update}) => <label key={label}>
          {label} ({meta.symbol})
          <input inputMode="decimal" value={value} onChange={event => { update(event.target.value) }} pattern="\d+(?:\.\d+)?" required/>
        </label>)}
      </fieldset>
      {error && <Empty error>{error}</Empty>}
      <div className="offer-actions">
        <button type="submit" className="solid-button" disabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save Treasury limits'}
        </button>
        <button type="button" className="plain-button" disabled={saving} onClick={() => { setEditing(false) }}>Cancel</button>
      </div>
    </form> : <dl className="limit-fields limit-values">
      {settings.map(({label, current}) => <div key={label}>
        <dt>{label}</dt><dd>{formatBaseUnits(current, budget.asset)}</dd>
      </div>)}
    </dl>}
  </section>
}

function WorkerClock({worker, running}: {worker?: Health['worker']; running: boolean}) {
  const [now, setNow] = useState(Date.now)
  const nextAt = Object.values(worker?.loops ?? {}).flatMap(loop => loop.nextRunAt ?? []).sort()[0]
  useEffect(() => {
    if (!running || !nextAt) return
    const clock = window.setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { window.clearInterval(clock) }
  }, [running, nextAt])

  if (!running) return <span>Offline</span>
  if (!nextAt) return <span>Unavailable</span>
  const seconds = Math.ceil((Date.parse(nextAt) - now) / 1000)
  if (seconds >= 3600) return <time dateTime={nextAt}>{loopTimestamp.format(new Date(nextAt))}</time>
  if (seconds <= 0) return <span>Check due</span>
  return <span role="timer" aria-label="Time until the next worker check">
    {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
  </span>
}

function localMinute(instant: Date) {
  return new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function LoopScheduleEditor({name, label, schedule, onSaved}: {
  name: WorkerLoopName
  label: string
  schedule?: WorkerLoopScheduleRead
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<{ interval?: string; start?: string }>({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const interval = draft.interval ?? (schedule ? String(schedule.intervalMs / 1000) : '')
  const savedStart = schedule?.startsAt ? localMinute(new Date(schedule.startsAt)) : ''
  const start = draft.start ?? savedStart
  const dirty = Math.round(Number(interval) * 1000) !== schedule?.intervalMs || start !== savedStart

  function edit(changes: typeof draft) {
    setDraft(current => ({ ...current, ...changes }))
    setSaved(false)
    setError('')
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !schedule || !dirty) return
    const newStart = start && start !== savedStart ? new Date(start) : null
    if (newStart && (!Number.isFinite(newStart.getTime()) || localMinute(newStart) !== start)) {
      setError('Choose a valid local time.')
      return
    }
    setSaving(true)
    setSaved(false)
    setError('')
    try {
      const response = await fetch('/api/owner/loops', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Kantora-Admin': '1' },
        redirect: 'error',
        body: JSON.stringify({
          name,
          intervalMs: Math.round(Number(interval) * 1000),
          startsAt: start === savedStart ? schedule.startsAt : newStart?.toISOString() ?? null,
        }),
      })
      if (!response.ok) {
        setError(readAdminError(await response.json().catch(() => null), 'Could not save the schedule.'))
        return
      }
      setDraft({})
      setSaved(true)
      onSaved()
    } catch {
      setError('Could not save the schedule.')
    } finally {
      setSaving(false)
    }
  }

  return <form className="setup-form loop-form" aria-label={label + ' schedule'} onSubmit={event => { void save(event) }}>
    <fieldset className="limit-fields" disabled={saving || !schedule}>
      <label>Run every
        <span className="loop-interval">
          <input type="number" min={minWorkerIntervalMs / 1000} max={maxWorkerIntervalMs / 1000} step="0.001" required
            aria-label="Run every (seconds)" placeholder="Choose interval" value={interval} onChange={event => { edit({ interval: event.target.value }) }}/>
          <span aria-hidden="true">sec</span>
        </span>
      </label>
      <label><span>First run <small>Optional</small></span>
        <input type="datetime-local" value={start} onChange={event => { edit({ start: event.target.value }) }}/>
      </label>
    </fieldset>
    <div className="loop-actions">
      <button className="plain-button" disabled={saving || !schedule || !dirty}>{saving ? 'Saving…' : 'Save schedule'}</button>
      {start && <button className="plain-button" type="button" disabled={saving || !schedule}
        onClick={() => { edit({ start: '' }) }}>Clear first run</button>}
      {saved && <span className="console-status" data-status="ok" role="status">Saved</span>}
    </div>
    {error && <Empty error>{error}</Empty>}
  </form>
}

function Trading({loops = false}: {loops?: boolean}) {
  const [healthRevision, setHealthRevision] = useState(0)
  const [pauseOverride, setPauseOverride] = useState<boolean>()
  const [togglePending, setTogglePending] = useState(false)
  const [controlError, setControlError] = useState('')
  const health = useAPI<Health>('/health', healthRevision, 5000)
  const traderApi = useAPI<OwnerTraderStatus>('/owner/trader')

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
        setControlError(readAdminError(body, 'Could not change the Trader status.'))
        return
      }
      setPauseOverride(nextPaused)
      setHealthRevision(value => value + 1)
    } catch {
      setControlError('Could not reach the server.')
    } finally {
      setTogglePending(false)
    }
  }

  return <div className="console-stack">
    <State result={traderApi}>{status => {
      const worker = health.data?.worker
      const paused = worker?.paused ?? pauseOverride ?? status.paused
      const trader = worker?.modules?.trader
      const configured = status.venues.filter(venue => venue.configured).length
      const state = paused ? 'Paused by operator' : !status.workerRunning ? 'Worker stopped'
        : !configured ? 'Configuration required' : trader?.state === 'degraded' ? 'Degraded'
        : !worker?.lastSuccessfulCycleAt ? 'Awaiting successful cycle' : 'Running'
      const controls = <div className="profile-controls">
        {!loops && <a className="solid-button" href="#/limits"><ShieldCheck size={16} aria-hidden="true"/>Trading limits</a>}
        {!loops && <a className="plain-button" href="#/loops"><CalendarClock size={16} aria-hidden="true"/>Schedules</a>}
        <button type="button" className="plain-button" disabled={togglePending || traderApi.loading} aria-describedby="pause-description"
          onClick={() => { void togglePause(!paused) }}>
          {loops && (paused ? <Play size={15} aria-hidden="true"/> : <Pause size={15} aria-hidden="true"/>)}
          {togglePending ? 'Updating…' : paused
            ? (loops ? 'Resume automation' : 'Resume trading')
            : (loops ? 'Pause automation' : 'Pause trading')}
        </button>
      </div>
      const pauseDescription = <p id="pause-description">Pauses new swaps, source ingestion and Treasury operations. Submitted transactions can still settle.</p>
      if (loops) {
        const workerState = paused ? 'Paused by operator' : status.workerRunning ? 'Running' : 'Worker stopped'
        return <div className="console-stack">
          <section className="console-panel decision-panel loop-summary">
            <div className="loop-summary-heading">
              <div className="loop-heading">
                <h2>Automation</h2>
                <span className="console-status" data-status={workerState === 'Running' ? 'ok' : workerState === 'Worker stopped' ? 'error' : 'attention'}>{workerState}</span>
              </div>
              {controls}
            </div>
            <dl className="profile-metrics">
              <div><dt>Last successful cycle</dt><dd>{worker?.lastSuccessfulCycleAt ? loopTimestamp.format(new Date(worker.lastSuccessfulCycleAt)) : 'Unavailable'}</dd></div>
              <div><dt>Next worker check</dt><dd><WorkerClock worker={worker} running={status.workerRunning}/></dd></div>
            </dl>
            {pauseDescription}
            {controlError && <Empty error>{controlError}</Empty>}
            {!health.loading && !worker?.loops && <Empty error>Schedules are unavailable.</Empty>}
          </section>

          <div className="loop-schedules">
            <div className="console-section-heading">
              <h2>Agent schedules</h2>
              <span className="loop-time-zone">{loopTimeZone}</span>
            </div>
            <div className="console-panel">
              {loopProfiles.map(({id, label, icon: Icon, action, href}) => {
                const module = worker?.modules?.[id]
                const schedule = worker?.loops?.[id]
                const scheduled = schedule?.startsAt && Date.parse(schedule.startsAt) > Date.now()
                const loopState = paused ? 'Paused' : !status.workerRunning ? 'Offline' : scheduled ? 'Scheduled'
                  : module?.state === 'ready' ? 'Running' : module?.state ?? 'Awaiting first pass'
                return <section className="loop-row" key={id} aria-labelledby={id + '-loop'}>
                  <div>
                    <div className="loop-heading">
                      <Icon size={18} strokeWidth={1.7} aria-hidden="true"/>
                      <h3 id={id + '-loop'}>{label}</h3>
                      <span className="console-status" data-status={loopState === 'Running' ? 'ok' : loopState === 'Awaiting first pass' ? 'neutral' : 'attention'}>
                        {loopState.charAt(0).toUpperCase() + loopState.slice(1)}
                      </span>
                    </div>
                    <dl className="loop-pass">
                      <div><dt>Last pass</dt><dd>{module?.lastTickAt ? <time dateTime={module.lastTickAt}>{loopTimestamp.format(new Date(module.lastTickAt))}</time> : '—'}</dd></div>
                      <div><dt>{paused ? 'Next check' : 'Next run'}</dt><dd>{schedule?.nextRunAt ? <time dateTime={schedule.nextRunAt}>{loopTimestamp.format(new Date(schedule.nextRunAt))}</time> : '—'}</dd></div>
                    </dl>
                    <a className="external" href={href}>{action}<ArrowRight size={14} aria-hidden="true"/></a>
                  </div>
                  <LoopScheduleEditor name={id} label={label} schedule={schedule} onSaved={() => { setHealthRevision(value => value + 1) }}/>
                </section>
              })}
            </div>
          </div>
        </div>
      }
      const agent = status.agents.find(item => item.role === 'trader')
      return <div className="overview-grid">
        <section className="console-panel trader-profile" aria-label="Trader profile">
          <div className="profile-header">
            <span className="profile-icon"><img src="/mark.svg" alt="" width="42" height="42"/></span>
            <div className="profile-title">
              <h2>{agent?.ensName ?? 'Trader'}</h2>
              {agent?.accountId ? <p>Hedera Testnet <External url={'https://hashscan.io/testnet/account/' + encodeURIComponent(agent.accountId)}>{agent.accountId}</External></p>
                : <p>Trading agent</p>}
            </div>
            <span className="console-status" data-status={state === 'Running' ? 'ok' : state === 'Worker stopped' ? 'error' : 'attention'}>{state}</span>
          </div>
          <dl className="profile-metrics">
            <div><dt>Last successful cycle</dt><dd>{worker?.lastSuccessfulCycleAt ? date(worker.lastSuccessfulCycleAt) : 'Unavailable'}</dd></div>
            <div><dt>Next worker check</dt><dd><WorkerClock worker={worker} running={status.workerRunning}/></dd></div>
            <div><dt>Configured venues</dt><dd>{configured} of {status.venues.length}</dd></div>
          </dl>
          {controls}
          {pauseDescription}
          {controlError && <Empty error>{controlError}</Empty>}
        </section>

        <section className="console-panel venue-panel" aria-label="Trading venues and contracts">
          <h2>Trading venues</h2>
          {status.venues.length ? status.venues.map(venue => <details key={venue.venue} className="venue-row">
            <summary><div><strong>{venue.venue === 'uniswap-v4' ? 'Uniswap v4' : 'SaucerSwap V2'}</strong>
              <span>{networkName(venue.network)} · {venue.configured ? 'Configured' : 'Unavailable'}</span></div>
              <ChevronDown size={16} aria-hidden="true"/></summary>
            <Fields items={[
              ['Trader payer', venue.payer ?? 'Unassigned'],
              ...(venue.routerId || venue.routerAddress ? [['Router', venue.routerId ?? venue.routerAddress] as [string, ReactNode]] : []),
              ...(venue.hookAddress && venue.hookExplorerUrl ? [['Treasury hook', <External url={venue.hookExplorerUrl}>{venue.hookAddress}</External>]] as [string, ReactNode][] : []),
            ]}/>
          </details>) : <Empty>No trading venues configured.</Empty>}
          <a className="external" href="#/addresses">Agent addresses<ArrowRight size={15} aria-hidden="true"/></a>
        </section>
      </div>
    }}</State>
    {!loops && <LatestDecisions/>}
  </div>
}

function LatestDecisions() {
  const events = useAPI<EventFeedResponse>('/events')
  return <section className="stack" aria-labelledby="latest-decisions">
    <div className="console-section-heading">
      <h2 id="latest-decisions">Latest decisions</h2>
      <a className="external" href="#/review">View decisions<ArrowRight size={15} aria-hidden="true"/></a>
    </div>
    <TradeHistory events={events.data?.events} owner preview/>
  </section>
}

function Transactions({review}: {review: boolean}) {
  const events = useAPI<EventFeedResponse>('/events')
  return <div className="stack">
    <nav className="console-tabs" aria-label="Transaction views">
      <a href="#/transactions" aria-current={!review ? 'page' : undefined}>Confirmed swaps</a>
      <a href="#/review" aria-current={review ? 'page' : undefined}>Trader decisions</a>
    </nav>
    <TradeHistory key={String(review)} events={events.data?.events} owner review={review}/>
  </div>
}

interface ResearchPurchase {
  signalId: string
  symbol: string
  summary: string
  evidenceUrl: string
  buyer: string
  recipient: string
  network: string
  asset: string
  amountBaseUnits: string
  settledAt: string
  txId: string
}

function Research() {
  const history = useAPI<{purchases: ResearchPurchase[]}>('/owner/research')
  const health = useAPI<Health>('/health')
  const checkout = health.data?.worker.modules?.research?.details?.x402Ready
  return <div className="stack">
    <div className="console-section-heading delivery-toolbar">
      <span className="console-status" data-status={checkout ? 'ok' : checkout === false ? 'attention' : 'neutral'}>
        {checkout === true ? 'x402 checkout ready' : checkout === false ? 'x402 checkout unavailable' : health.loading ? 'Checking checkout status…' : 'Checkout status unavailable'}
      </span>
      <div>
        <a className="plain-button" href="/llms.txt">x402 API guide<ArrowUpRight size={15} aria-hidden="true"/></a>
        <a className="plain-button" href="/#/research">Signal catalog<ArrowUpRight size={15} aria-hidden="true"/></a>
      </div>
    </div>
    <section className="stack operator-section">
      <h2>Paid deliveries</h2>
      <State result={history}>{({purchases}) => purchases.length ? purchases.map(purchase => (
        <Expandable key={purchase.txId} title={purchase.symbol + ' · ' + date(purchase.settledAt)}>
          <p>{purchase.summary}</p>
          <Fields items={[
            ['Signal buyer (Trader)', purchase.buyer],
            ['Signal seller (Research)', purchase.recipient],
            ['x402 payment', formatBaseUnits(purchase.amountBaseUnits, purchase.asset) + ' · ' + networkName(purchase.network)],
            ['Payment receipt (HashScan)', <External url={'https://hashscan.io/' + (purchase.network.includes('mainnet') ? 'mainnet' : 'testnet') + '/transaction/' + encodeURIComponent(purchase.txId.replace(/@(\d+)\./, '-$1-'))}>{purchase.txId}</External>],
            ['Signal', purchase.signalId],
            ['Analyzed market event', <External url={purchase.evidenceUrl}>Open market tx</External>],
          ]}/>
        </Expandable>
      )) : <Empty>No paid Research deliveries recorded.</Empty>}</State>
    </section>
  </div>
}

function walletId(scope: TreasuryScopeSummary) {
  return scope.network + ':' + scope.payer
}

function walletExplorer(network: string, address: string) {
  const explorer = network === 'ethereum-sepolia' || network === 'sepolia' ? 'https://sepolia.etherscan.io/address/'
    : network === 'ethereum-mainnet' ? 'https://etherscan.io/address/'
    : network === 'hedera-testnet' ? 'https://hashscan.io/testnet/account/'
    : network === 'hedera-mainnet' ? 'https://hashscan.io/mainnet/account/' : undefined
  return explorer ? explorer + encodeURIComponent(address) : undefined
}

function walletName(scope: TreasuryScopeSummary, status: OwnerTraderStatus) {
  const trader = status.agents.find(agent => agent.role === 'trader')
  const knownTrader = status.venues.some(venue => venue.network === scope.network
    && venue.payer?.toLowerCase() === scope.payer.toLowerCase())
    || (scope.network.startsWith('hedera-') && trader?.accountId === scope.payer)
  return knownTrader ? 'Trader wallet' : 'Managed wallet'
}

function shortAddress(address: string) {
  return address.length > 18 ? address.slice(0, 8) + '…' + address.slice(-6) : address
}

const assetIcons: Partial<Record<string, string>> = {
  ETH: '/brands/ethereum.png',
  USDC: '/brands/usdc.png',
  HBAR: '/brands/hedera.png',
  WHBAR: '/brands/hedera.png',
}

function AssetLabel({asset}: {asset: string}) {
  const {symbol} = assetMeta(asset)
  const icon = assetIcons[symbol]
  return <span className="asset-label">
    {icon ? <img src={icon} width="24" height="24" alt=""/> : <Coins size={24} aria-hidden="true"/>}
    {symbol}
  </span>
}

function Wallets({limits, selectedWallet}: {limits: boolean; selectedWallet?: string}) {
  const [revision, setRevision] = useState(0)
  const [selection, setSelection] = useState(() => selectedWallet ? decodeWallet(selectedWallet) : '')
  const [notice, setNotice] = useState('')
  const result = useAPI<OwnerTraderStatus>('/owner/trader', revision)

  return <div className="stack">
    {notice && <p className="console-notice" role="status"><Check size={16} aria-hidden="true"/>{notice}</p>}
    <State result={result}>{status => {
    const current = status.scopes.some(scope => walletId(scope) === selection) ? selection : ''
    const scopes = current ? status.scopes.filter(scope => walletId(scope) === current) : status.scopes
    const totals = new Map<string, {asset: string; network: string; balance: bigint; wallets: number}>()
    if (!limits && scopes.length > 1) {
      for (const scope of scopes) {
        for (const budget of scope.budgets) {
          const key = scope.network + ':' + budget.asset
          const previous = totals.get(key)
          const balance = (previous?.balance ?? 0n) + BigInt(budget.confirmedBalanceBaseUnits)
          totals.set(key, {asset: budget.asset, network: scope.network, balance, wallets: (previous?.wallets ?? 0) + 1})
        }
      }
    }
    const combinedTotals = [...totals].filter(([, total]) => total.wallets > 1)

    return <div className="console-stack">
      <div className="console-section-heading wallet-toolbar">
        <div className="console-filter">
          <label htmlFor="managed-wallet">Wallet</label>
          <select id="managed-wallet" value={current} onChange={event => { setSelection(event.target.value); setNotice('') }}>
            <option value="">All wallets</option>
            {status.scopes.map(scope => <option key={walletId(scope)} value={walletId(scope)}>
              {walletName(scope, status)} · {networkName(scope.network)} · {shortAddress(scope.payer)}
            </option>)}
          </select>
        </div>
        <div className="wallet-actions">
          {status.preview && <p className="wallet-preview-note">Preview balances</p>}
          {limits
            ? <a className="external" href="#/sources/x">X account purchase schedules<ArrowRight size={15} aria-hidden="true"/></a>
            : <a className="plain-button" href="#/addresses"><BookUser size={16} aria-hidden="true"/>Address book</a>}
        </div>
      </div>
      {scopes.length === 0 && <Empty>No funded wallet scopes are recorded in Treasury.</Empty>}
      {combinedTotals.length > 0 && <dl className="console-totals" aria-label="Total managed balances by asset and network">
        {combinedTotals.map(([key, {asset, network, balance}]) => <div key={key}>
          <dt>{networkName(network)}</dt><dd>{formatBaseUnits(String(balance), asset)}</dd>
        </div>)}
      </dl>}
      {scopes.map(scope => {
        const explorer = walletExplorer(scope.network, scope.payer)
        const addressLabel = scope.network.startsWith('hedera-') ? 'Account ID' : 'Wallet address'
        return <section key={walletId(scope)} className="console-panel wallet-section">
        <div className="wallet-heading">
          <div className="wallet-profile">
            <div className="wallet-name"><h2>{walletName(scope, status)}</h2>
              <span className="wallet-network">{networkName(scope.network)}</span>
            </div>
            <div className="wallet-address">
              <span>{addressLabel}</span>
              {explorer ? <External url={explorer}><code>{scope.payer}</code></External> : <code>{scope.payer}</code>}
            </div>
          </div>
          <div className="wallet-actions">
            <span className="console-status" data-status={scope.operatorPaused ? 'attention' : 'ok'}>{scope.operatorPaused ? 'Paused' : 'Enabled'}</span>
            {!limits && <a className="plain-button" href={'#/limits/' + encodeURIComponent(walletId(scope))}>Trading limits<ArrowRight size={15} aria-hidden="true"/></a>}
          </div>
        </div>
        {scope.budgets.length === 0 ? <Empty>No assets recorded for this wallet.</Empty>
          : limits ? scope.budgets.map(budget => <BudgetLimitEditor
            key={budget.asset} network={scope.network} payer={scope.payer} budget={budget}
            onSaved={() => {
              setNotice(assetMeta(budget.asset).symbol + ' limits saved for ' + scope.payer + '.')
              setRevision(value => value + 1)
            }}
          />) : <div className="console-table-scroll" tabIndex={0} role="region" aria-label="Wallet balances">
            <table className="console-table wallet-balance-table">
              <thead><tr><th scope="col">Asset</th><th scope="col">Confirmed balance</th><th scope="col">Reserved</th><th scope="col">Spent today</th></tr></thead>
              <tbody>{scope.budgets.map(budget => <tr key={budget.asset}>
                <th scope="row"><AssetLabel asset={budget.asset}/></th>
                <td>{formatBaseUnits(budget.confirmedBalanceBaseUnits, budget.asset)}</td>
                <td>{formatBaseUnits(budget.reservedBaseUnits, budget.asset)}</td>
                <td>{formatBaseUnits(budget.spentTodayBaseUnits, budget.asset)}</td>
              </tr>)}</tbody>
            </table>
          </div>}
      </section>})}
    </div>
  }}</State></div>
}

function Addresses() {
  const result = useAPI<OwnerTraderStatus>('/owner/trader')
  const [copyStatus, setCopyStatus] = useState('')

  async function copyAddress(address: string, label: string) {
    try {
      await navigator.clipboard.writeText(address)
      setCopyStatus(label + ' address copied.')
    } catch {
      setCopyStatus('Clipboard unavailable. Select the address to copy it.')
    }
  }

  return <State result={result}>{({agents, venues}) => {
    const hedera = venues.find(venue => venue.venue === 'saucerswap-v2')
    const uniswap = venues.find(venue => venue.venue === 'uniswap-v4')
    const addresses = agents.filter(agent => ['trader', 'research', 'treasury'].includes(agent.role)).flatMap(agent => {
      const entries: {agent: typeof agent; network: string; address: string; purpose: string}[] = []
      if (agent.accountId && hedera) {
        entries.push({agent, network: hedera.network, address: agent.accountId, purpose: 'Account ID'})
      }
      if (uniswap && agent.role === 'trader' && uniswap.payer) {
        entries.push({agent, network: uniswap.network, address: uniswap.payer, purpose: 'Swap wallet'})
      }
      if (uniswap && agent.role === 'treasury' && uniswap.treasurySigner) {
        entries.push({agent, network: uniswap.network, address: uniswap.treasurySigner, purpose: 'Swap permit signer'})
      }
      return entries
    })
    return <div className="stack">
      {addresses.length ? <div className="console-panel console-table-scroll" tabIndex={0} role="region" aria-label="Agent addresses">
        <table className="console-table address-table">
          <thead><tr><th scope="col">Agent</th><th scope="col">Network</th><th scope="col">Address</th><th scope="col">Copy</th></tr></thead>
          <tbody>{addresses.map(({agent, network, address, purpose}) => {
            const explorer = walletExplorer(network, address)
            return <tr key={agent.ensName + network}>
              <th scope="row">{agent.ensName}<span className="console-table-subtitle">{purpose}</span></th>
              <td>{networkName(network)}</td>
              <td>{explorer ? <External url={explorer}><code>{address}</code></External> : <code>{address}</code>}</td>
              <td><button className="plain-button icon-button" type="button" aria-label={'Copy ' + agent.role + ' address on ' + networkName(network)}
                onClick={() => { void copyAddress(address, agent.ensName) }}><Copy size={16} aria-hidden="true"/></button></td>
            </tr>
          })}</tbody>
        </table>
      </div> : <Empty>No agent addresses configured.</Empty>}
      {copyStatus && <p className="section-description" role="status">{copyStatus}</p>}
    </div>
  }}</State>
}

function ConsoleNav({section}: {section: AdminSection}) {
  const activeSection = section === 'review' ? 'transactions' : section
  return <nav className="console-nav" aria-label="Operator navigation">
    {navGroups.map(({label, items}) => <div key={label}>
      <p className="console-nav-label">{label}</p>
      {items.map(key => {
        const {label: title, icon: Icon} = sections[key]
        return <a className="plain-button" key={key} href={'#/' + key} aria-current={key === activeSection ? 'page' : undefined}>
          <Icon size={18} strokeWidth={1.7} aria-hidden="true"/>{title}
        </a>
      })}
    </div>)}
  </nav>
}

function Admin() {
  const [{ section, sourceGroup, detailId }, setAdminRoute] = useState(parseAdminRoute)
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
        setError('Could not check the operator session.')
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

  const signedIn = session === 'signed-in'
  return <>
    <SkipLink/>
    <header className={signedIn ? 'console-header' : undefined}><div className="frame header admin-header">
      <a className="brand" href={signedIn ? '#/overview' : '/#/about'} aria-label="Kantora"><img className="brand-mark" src="/mark.svg" width="32" height="32" alt=""/>Kantora</a>
      <span className="admin-label">Operator</span>
      {signedIn ? <details className="operator-menu">
        <summary className="plain-button">Session<ChevronDown size={14} aria-hidden="true"/></summary>
        <div><a className="plain-button" href="/">Public site<ArrowUpRight size={14} aria-hidden="true"/></a>
          <button className="plain-button" type="button" disabled={pending} onClick={() => { void signOut() }}>Sign out</button></div>
      </details> : <a className="workspace-link" href="/">Public site<ArrowUpRight size={16} aria-hidden="true"/></a>}
    </div></header>
    <div className={signedIn ? 'console-shell' : 'console-entry'}>
      {signedIn && <aside className="console-sidebar"><ConsoleNav section={section}/></aside>}
      <main className={signedIn ? 'admin-main console-main' : 'frame admin-main admin-entry'} id="content" tabIndex={-1}>
      {session === 'checking' ? <WaitProgress label="Checking operator session…"/>
        : session === 'signed-out' ? <section className="admin-login" aria-labelledby="admin-login-title">
          <h1 id="admin-login-title">Operator sign-in</h1>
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
          {error && <Empty error>{error}</Empty>}
          <h1>{detailId && section === 'transactions' ? 'Transaction details'
            : detailId && section === 'review' ? 'Decision details'
            : sections[section === 'review' ? 'transactions' : section].label}</h1>
          {section === 'overview' || section === 'loops' ? <Trading loops={section === 'loops'}/>
            : section === 'transactions' || section === 'review' ? detailId ? <div className="stack">
              <a className="back" href={'#/' + section}><ArrowLeft size={15} aria-hidden="true"/>{section === 'review' ? 'Trader decisions' : 'Transactions'}</a>
              <TradeDetail key={detailId} id={detailId} owner/>
            </div> : <Transactions review={section === 'review'}/>
            : section === 'research' ? <Research/>
            : section === 'addresses' ? <Addresses/>
            : section === 'wallets' || section === 'limits' ? <Wallets key={section + (detailId ?? '')} limits={section === 'limits'} selectedWallet={detailId}/>
            : <AdminSources group={sourceGroup} key={sourceGroup}/>}
        </>}
      </main>
    </div>
  </>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<Admin/>)
