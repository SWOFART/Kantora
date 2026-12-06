import { useCallback, useEffect, useState } from 'react'
import { ArrowUpRight, ShieldCheck } from 'lucide-react'
import { Empty, Expandable, External } from './ui-primitives'
import { WaitProgress } from './progress'
import { formatPaymentPrice, networkName } from './watch-data'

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
    <div><dt>Price per signal</dt><dd><span>{formatPaymentPrice(preferences.priceBaseUnits, preferences.asset)}</span>
      {preferences.network && <span className="payment-network">{networkName(preferences.network)}</span>}
    </dd></div>
    {preferences.recipientAccountId && <div><dt>Payment recipient</dt><dd>{preferences.recipientAccountId}</dd></div>}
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

  const research = directory?.agents.find(agent => agent.role === 'research')
  const name = research?.ensName ?? 'research.kantora.eth'
  const verification = verifications[name]
  const requestedResearch = !initialEnsName || initialEnsName === name

  useEffect(() => {
    if (!research || !requestedResearch) return
    const controller = new AbortController()
    void verifyOnChain(name, controller.signal)
    return () => { controller.abort() }
  }, [name, research, requestedResearch, verifyOnChain])

  if (dirLoading) return <WaitProgress label="Loading Research identity…"/>
  if (dirError) return <Empty error>{dirError}</Empty>
  if (!requestedResearch) return <Empty>Trader and Treasury profiles are in the <a href="/operator">operator workspace</a>.</Empty>
  if (!research) return <Empty>Research identity is unavailable.</Empty>

  return <div className="stack">
    <section className="detail-section" aria-label="Kantora Research">
      <h2>{name}</h2>
      <p>Find Kantora’s paid signal offers and the public keys used to verify what your agent receives.</p>
      <div className="offer-actions">
        <a className="solid-button" href="#/research">Browse paid signals<ArrowUpRight size={15} aria-hidden="true"/></a>
        <a className="external" href="/api/research/keys">Verification keys<ArrowUpRight size={14} aria-hidden="true"/></a>
      </div>
    </section>
    <Expandable title="Research account and ENS records" defaultOpen>
      <AgentIdentityFields agent={verification?.outcome?.status === 'resolved' ? verification.outcome : research}/>
      {verification?.loading && <WaitProgress label="Querying Sepolia ENSv2…"/>}
      {verification?.error && <Empty error>{verification.error}</Empty>}
      {verification?.outcome && <OnchainVerificationResult outcome={verification.outcome}/>}
      <button type="button" className="plain-button" disabled={verification?.loading} onClick={() => { void verifyOnChain(name) }}>
        <ShieldCheck size={15} aria-hidden="true"/>Verify on Sepolia
      </button>
    </Expandable>
  </div>
}
