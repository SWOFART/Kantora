import { useEffect, useState, type SyntheticEvent } from 'react'
import { ArrowUpRight, Search } from 'lucide-react'
import { Empty, Expandable } from './ui-primitives'
import { WaitProgress } from './progress'

interface AgentIdentity {
  ensName: string
  status?: 'resolved'
  resolutionSource?: string
  role: string
  displayName?: string
  description?: string
  capabilities?: readonly string[]
  resolvedAt?: string
  expiresAt?: string | null
  endpoints?: {
    baseUrl: string
    llmsTxt?: string
    researchOffers?: string
  }
  bindings?: {
    hederaNetwork?: string
    accountId: string | null
    evmAddress: string | null
    hcsTopicId: string | null
    verified?: boolean
  }
  hcs14?: {
    uaid: string
    resolutionStatus?: string
  }
  paymentPreferences?: {
    protocol: string
    network?: string
    asset: string
    priceBaseUnits: string
    recipientAccountId: string | null
  }
}

interface DirectoryResponse {
  rootDomain: string
  network: string
  chainId: number
  agents: AgentIdentity[]
}

interface LookupOutcome extends Partial<Omit<AgentIdentity, 'status'>> {
  status: string
  reason?: string
  message?: string
  expiredAt?: string
}

function AgentPayment({preferences}: {preferences: NonNullable<AgentIdentity['paymentPreferences']>}) {
  return <>
    <div><dt>x402 price</dt><dd>{preferences.priceBaseUnits} base units ({preferences.asset})</dd></div>
    {preferences.recipientAccountId && <div><dt>Payment recipient</dt><dd>{preferences.recipientAccountId}</dd></div>}
    <div><dt>Research</dt><dd><a href="#/research">Browse signal offers</a></dd></div>
  </>
}

export function AgentsView({ initialEnsName }: { initialEnsName?: string }) {
  const [directory, setDirectory] = useState<DirectoryResponse | undefined>()
  const [dirLoading, setDirLoading] = useState(true)
  const [dirError, setDirError] = useState('')

  const [query, setQuery] = useState(initialEnsName ?? '')
  const [lookupLoading, setLookupLoading] = useState(false)
  const [lookupOutcome, setLookupOutcome] = useState<LookupOutcome | undefined>()
  const [lookupError, setLookupError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setDirLoading(true)
    fetch('/api/agents', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load agents directory.')
        const data = (await response.json()) as DirectoryResponse
        if (!controller.signal.aborted) {
          setDirectory(data)
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setDirError(error instanceof Error ? error.message : 'Could not load agents directory.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setDirLoading(false)
        }
      })
    return () => {
      controller.abort()
    }
  }, [])

  async function resolveName(name: string, signal?: AbortSignal) {
    const clean = name.trim()
    if (!clean) return
    setLookupLoading(true)
    setLookupError('')
    setLookupOutcome(undefined)
    try {
      const response = await fetch('/api/agents/' + encodeURIComponent(clean), { signal })
      const body = (await response.json().catch(() => null)) as LookupOutcome | null
      if (signal?.aborted) return
      if (body && typeof body.status === 'string') {
        setLookupOutcome(body)
        return
      }
      setLookupError('Unexpected response while resolving ENS name.')
    } catch (error: unknown) {
      if (!signal?.aborted) {
        setLookupError(error instanceof Error ? error.message : 'Could not resolve ENS name.')
      }
    } finally {
      if (!signal?.aborted) {
        setLookupLoading(false)
      }
    }
  }

  useEffect(() => {
    if (!initialEnsName) return
    setQuery(initialEnsName)
    const controller = new AbortController()
    void resolveName(initialEnsName, controller.signal)
    return () => {
      controller.abort()
    }
  }, [initialEnsName])

  function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    const clean = query.trim()
    if (!clean) return
    location.hash = '#/agents/' + encodeURIComponent(clean)
  }

  return (
    <div className="stack">
      <section className="source-setup" aria-label="Agent coordination and on-chain enforcement">
        <div className="setup-panel agent-search-panel">
          <strong>Agent Coordination &amp; On-Chain Enforcement</strong>
          <p className="policy-muted">
            <strong>research.kantora.eth</strong> sells Ed25519-signed signals over x402 on Hedera Testnet
            {' → '}
            <strong>trader.kantora.eth</strong> compares Uniswap v4 and SaucerSwap V2 quotes and executes bounded trades
            {' → '}
            <strong>treasury.kantora.eth</strong> enforces PostgreSQL budgets, pause state, and on-chain EIP-191 swap permits via{' '}
            <a
              className="external"
              href="https://sepolia.etherscan.io/address/0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080"
              target="_blank"
              rel="noreferrer"
            >
              KantoraTreasuryGateHook (0x6E7C…c080)
              <ArrowUpRight size={14} />
            </a>.
          </p>
          <div className="offer-actions">
            <a className="external" href="/llms.txt">
              Machine-readable /llms.txt
              <ArrowUpRight size={14} />
            </a>
            <a className="external" href="#/activity/trades">
              Trader outcomes
              <ArrowUpRight size={14} />
            </a>
          </div>
        </div>
      </section>

      <section className="source-setup" aria-label="Find agent by ENS name">
        <div className="setup-panel agent-search-panel">
          <form className="agent-search" onSubmit={submit}>
            <label>
              Resolve ENSv2 name
              <div className="inline-row">
                <input
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value)
                  }}
                  placeholder="research.kantora.eth"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                />
                <button className="solid-button" type="submit" disabled={lookupLoading}>
                  <Search size={15} aria-hidden="true" />
                  Resolve
                </button>
              </div>
            </label>
          </form>

          {lookupLoading && <WaitProgress label="Resolving ENS identity…" />}
          {lookupError && <Empty error>{lookupError}</Empty>}
          {lookupOutcome && (
            <div className="agent-result">
              {lookupOutcome.status === 'resolved' ? (
                <dl>
                  <div>
                    <dt>ENS name</dt>
                    <dd>{lookupOutcome.ensName}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>
                      Resolved
                      {lookupOutcome.resolutionSource ? ` (${lookupOutcome.resolutionSource})` : ''}
                    </dd>
                  </div>
                  {lookupOutcome.displayName && (
                    <div>
                      <dt>Display name</dt>
                      <dd>{lookupOutcome.displayName}</dd>
                    </div>
                  )}
                  {lookupOutcome.role && (
                    <div>
                      <dt>Role</dt>
                      <dd>{lookupOutcome.role}</dd>
                    </div>
                  )}
                  {lookupOutcome.description && (
                    <div>
                      <dt>Description</dt>
                      <dd>{lookupOutcome.description}</dd>
                    </div>
                  )}
                  {lookupOutcome.bindings?.accountId && (
                    <div>
                      <dt>Hedera account</dt>
                      <dd>{lookupOutcome.bindings.accountId}</dd>
                    </div>
                  )}
                  {lookupOutcome.bindings?.evmAddress && (
                    <div>
                      <dt>EVM address</dt>
                      <dd>{lookupOutcome.bindings.evmAddress}</dd>
                    </div>
                  )}
                  {lookupOutcome.bindings?.hcsTopicId && (
                    <div>
                      <dt>HCS topic</dt>
                      <dd>{lookupOutcome.bindings.hcsTopicId}</dd>
                    </div>
                  )}
                  {lookupOutcome.hcs14?.uaid && (
                    <div>
                      <dt>HCS-14 UAID</dt>
                      <dd>{lookupOutcome.hcs14.uaid}</dd>
                    </div>
                  )}
                  {lookupOutcome.endpoints?.baseUrl && (
                    <div>
                      <dt>Endpoint</dt>
                      <dd>
                        {lookupOutcome.endpoints.baseUrl.startsWith('https://') ? (
                          <a
                            className="external"
                            href={lookupOutcome.endpoints.baseUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {lookupOutcome.endpoints.baseUrl}
                            <ArrowUpRight size={14} />
                          </a>
                        ) : (
                          lookupOutcome.endpoints.baseUrl
                        )}
                      </dd>
                    </div>
                  )}
                  {lookupOutcome.paymentPreferences && <AgentPayment preferences={lookupOutcome.paymentPreferences}/>}
                  {lookupOutcome.capabilities && lookupOutcome.capabilities.length > 0 && (
                    <div>
                      <dt>Capabilities</dt>
                      <dd>{lookupOutcome.capabilities.join(', ')}</dd>
                    </div>
                  )}
                  {lookupOutcome.resolvedAt && (
                    <div>
                      <dt>Resolved at</dt>
                      <dd>{lookupOutcome.resolvedAt}</dd>
                    </div>
                  )}
                  {lookupOutcome.expiresAt && (
                    <div>
                      <dt>Expires at</dt>
                      <dd>{lookupOutcome.expiresAt}</dd>
                    </div>
                  )}
                </dl>
              ) : (
                <Empty error>
                  {lookupOutcome.status.toUpperCase()}
                  {lookupOutcome.reason ? ` (${lookupOutcome.reason})` : ''}
                  {lookupOutcome.expiredAt ? ` · expired ${lookupOutcome.expiredAt}` : ''}
                  {lookupOutcome.message ? ` — ${lookupOutcome.message}` : ''}
                </Empty>
              )}
            </div>
          )}
        </div>
      </section>

      {dirLoading ? (
        <WaitProgress label="Loading agent directory…" />
      ) : dirError ? (
        <Empty error>{dirError}</Empty>
      ) : directory ? (
        <div className="stack">
          {directory.agents.map((agent) => (
            <Expandable key={agent.ensName} title={`${agent.ensName} · ${agent.role}`}>
              <dl>
                <div>
                  <dt>ENS name</dt>
                  <dd>
                    <a href={'#/agents/' + encodeURIComponent(agent.ensName)}>{agent.ensName}</a>
                  </dd>
                </div>
                {agent.displayName && (
                  <div>
                    <dt>Display name</dt>
                    <dd>{agent.displayName}</dd>
                  </div>
                )}
                {agent.bindings?.accountId && (
                  <div>
                    <dt>Hedera account</dt>
                    <dd>{agent.bindings.accountId}</dd>
                  </div>
                )}
                {agent.bindings?.evmAddress && (
                  <div>
                    <dt>EVM address</dt>
                    <dd>{agent.bindings.evmAddress}</dd>
                  </div>
                )}
                {agent.bindings?.hcsTopicId && (
                  <div>
                    <dt>HCS topic</dt>
                    <dd>{agent.bindings.hcsTopicId}</dd>
                  </div>
                )}
                {agent.hcs14?.uaid && (
                  <div>
                    <dt>HCS-14 UAID</dt>
                    <dd>{agent.hcs14.uaid}</dd>
                  </div>
                )}
                {agent.endpoints?.baseUrl && (
                  <div>
                    <dt>Endpoint</dt>
                    <dd>
                      {agent.endpoints.baseUrl.startsWith('https://') ? (
                        <a
                          className="external"
                          href={agent.endpoints.baseUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {agent.endpoints.baseUrl}
                          <ArrowUpRight size={14} />
                        </a>
                      ) : (
                        agent.endpoints.baseUrl
                      )}
                    </dd>
                  </div>
                )}
                {agent.paymentPreferences && <AgentPayment preferences={agent.paymentPreferences}/>}
                {agent.capabilities && agent.capabilities.length > 0 && (
                  <div>
                    <dt>Capabilities</dt>
                    <dd>{agent.capabilities.join(', ')}</dd>
                  </div>
                )}
                {agent.resolvedAt && (
                  <div>
                    <dt>Resolved at</dt>
                    <dd>{agent.resolvedAt}</dd>
                  </div>
                )}
                {agent.expiresAt && (
                  <div>
                    <dt>Expires at</dt>
                    <dd>{agent.expiresAt}</dd>
                  </div>
                )}
              </dl>
            </Expandable>
          ))}
        </div>
      ) : null}
    </div>
  )
}
