import { useCallback, useEffect, useState } from 'react'
import { ArrowUpRight, ShieldCheck } from 'lucide-react'
import { Empty, Expandable, External } from './ui-primitives'
import { WaitProgress } from './progress'

interface AgentIdentity {
  ensName: string
  status?: 'resolved'
  resolutionSource?: string
  network?: {
    name: string
    chainId: number
    registryAddress: string
    resolverAddress: string
  }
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
  updatePermissions?: {
    owner: string
    scopedUpdater: string | null
    allowedKeys: readonly string[]
    policy: string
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

interface VerificationState {
  loading: boolean
  outcome?: LookupOutcome
  error?: string
}

function AgentPayment({preferences}: {preferences: NonNullable<AgentIdentity['paymentPreferences']>}) {
  return <>
    <div><dt>x402 price</dt><dd>{preferences.priceBaseUnits} base units ({preferences.asset})</dd></div>
    {preferences.recipientAccountId && <div><dt>Payment recipient</dt><dd>{preferences.recipientAccountId}</dd></div>}
    <div><dt>Research</dt><dd><a href="#/research">Browse paid signals</a></dd></div>
  </>
}

function AgentIdentityFields({agent}: {agent: Partial<Omit<AgentIdentity, 'status'>>}) {
  return (
    <dl>
      {agent.ensName && (
        <div>
          <dt>ENS name</dt>
          <dd>
            <a href={'#/agents/' + encodeURIComponent(agent.ensName)}>{agent.ensName}</a>
          </dd>
        </div>
      )}
      {agent.displayName && (
        <div>
          <dt>Display name</dt>
          <dd>{agent.displayName}</dd>
        </div>
      )}
      {agent.description && (
        <div>
          <dt>Description</dt>
          <dd>{agent.description}</dd>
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
              <External url={agent.endpoints.baseUrl}>{agent.endpoints.baseUrl}</External>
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
      {agent.expiresAt && (
        <div>
          <dt>Expires at</dt>
          <dd>{agent.expiresAt}</dd>
        </div>
      )}
    </dl>
  )
}

function OnchainVerificationResult({outcome}: {outcome: LookupOutcome}) {
  if (outcome.status !== 'resolved') {
    return (
      <Empty error>
        {outcome.status.toUpperCase()}
        {outcome.reason ? ` (${outcome.reason})` : ''}
        {outcome.expiredAt ? ` · expired ${outcome.expiredAt}` : ''}
        {outcome.message ? ` — ${outcome.message}` : ''}
      </Empty>
    )
  }
  return (
    <section className="source-activity" aria-label="Sepolia ENSv2 verification">
      <h3>On-chain ENSv2 verification</h3>
      <dl>
        <div>
          <dt>Resolution</dt>
          <dd>Resolved ({outcome.resolutionSource ?? 'configured_directory'})</dd>
        </div>
        {outcome.network?.resolverAddress && (
          <div>
            <dt>Sepolia resolver</dt>
            <dd>
              <External url={'https://sepolia.etherscan.io/address/' + encodeURIComponent(outcome.network.resolverAddress)}>
                {outcome.network.resolverAddress}
              </External>
            </dd>
          </div>
        )}
        {outcome.updatePermissions?.owner && (
          <div>
            <dt>ENS owner</dt>
            <dd>{outcome.updatePermissions.owner}</dd>
          </div>
        )}
        {outcome.updatePermissions?.scopedUpdater && (
          <div>
            <dt>Scoped updater</dt>
            <dd>{outcome.updatePermissions.scopedUpdater}</dd>
          </div>
        )}
        {outcome.updatePermissions && outcome.updatePermissions.allowedKeys.length > 0 && (
          <div>
            <dt>Allowed keys</dt>
            <dd>{outcome.updatePermissions.allowedKeys.join(', ')}</dd>
          </div>
        )}
        {outcome.resolvedAt && (
          <div>
            <dt>Verified at</dt>
            <dd>{outcome.resolvedAt}</dd>
          </div>
        )}
      </dl>
    </section>
  )
}

export function AgentsView({ initialEnsName }: { initialEnsName?: string }) {
  const [directory, setDirectory] = useState<DirectoryResponse | undefined>()
  const [dirLoading, setDirLoading] = useState(true)
  const [dirError, setDirError] = useState('')
  const [verifications, setVerifications] = useState<Record<string, VerificationState | undefined>>({})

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

  const verifyOnChain = useCallback(async (ensName: string, signal?: AbortSignal) => {
    const clean = ensName.trim().toLowerCase()
    if (!clean) return
    setVerifications((prev) => ({ ...prev, [clean]: { loading: true } }))
    try {
      const response = await fetch('/api/agents/' + encodeURIComponent(clean), { signal })
      const body = (await response.json().catch(() => null)) as LookupOutcome | null
      if (signal?.aborted) return
      if (body && typeof body.status === 'string') {
        setVerifications((prev) => ({ ...prev, [clean]: { loading: false, outcome: body } }))
        return
      }
      setVerifications((prev) => ({ ...prev, [clean]: { loading: false, error: 'Unexpected response while verifying ENS.' } }))
    } catch (error: unknown) {
      if (!signal?.aborted) {
        setVerifications((prev) => ({
          ...prev,
          [clean]: { loading: false, error: error instanceof Error ? error.message : 'Could not verify ENSv2 record.' },
        }))
      }
    }
  }, [])

  const normalizedInitial = initialEnsName?.trim().toLowerCase()

  useEffect(() => {
    if (!normalizedInitial) return
    const controller = new AbortController()
    void verifyOnChain(normalizedInitial, controller.signal)
    return () => {
      controller.abort()
    }
  }, [normalizedInitial, verifyOnChain])

  const externalLookup = normalizedInitial && directory && !directory.agents.some((a) => a.ensName.toLowerCase() === normalizedInitial)
    ? verifications[normalizedInitial]
    : undefined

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
            <a className="external" href="#/activity">
              Trader decisions
              <ArrowUpRight size={14} />
            </a>
          </div>
        </div>
      </section>

      {externalLookup && (
        <section className="source-setup" aria-label="Resolved ENS agent">
          <div className="setup-panel agent-search-panel">
            <strong>{normalizedInitial}</strong>
            {externalLookup.loading && <WaitProgress label="Querying Sepolia ENSv2…" />}
            {externalLookup.error && <Empty error>{externalLookup.error}</Empty>}
            {externalLookup.outcome && (
              <>
                {externalLookup.outcome.status === 'resolved' && <AgentIdentityFields agent={externalLookup.outcome} />}
                <OnchainVerificationResult outcome={externalLookup.outcome} />
              </>
            )}
          </div>
        </section>
      )}

      {dirLoading ? (
        <WaitProgress label="Loading agent directory…" />
      ) : dirError ? (
        <Empty error>{dirError}</Empty>
      ) : directory ? (
        <div className="stack">
          {directory.agents.map((agent) => {
            const key = agent.ensName.toLowerCase()
            const state = verifications[key]
            const isSelected = normalizedInitial === key
            return (
              <Expandable key={agent.ensName} title={`${agent.ensName} · ${agent.role}`} defaultOpen={isSelected}>
                <AgentIdentityFields agent={agent} />
                <div className="admin-budget-actions">
                  <button
                    type="button"
                    className="plain-button"
                    disabled={state?.loading}
                    onClick={() => { void verifyOnChain(agent.ensName) }}
                  >
                    <ShieldCheck size={15} aria-hidden="true" />
                    {state?.loading
                      ? 'Verifying on Sepolia…'
                      : state?.outcome?.status === 'resolved'
                        ? 'Re-verify ENSv2 on-chain'
                        : 'Verify ENSv2 on-chain'}
                  </button>
                </div>
                {state?.loading && <WaitProgress label="Querying Sepolia ENSv2…" />}
                {state?.error && <Empty error>{state.error}</Empty>}
                {state?.outcome && <OnchainVerificationResult outcome={state.outcome} />}
              </Expandable>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
