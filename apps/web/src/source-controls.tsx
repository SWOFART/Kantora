import { useEffect, useState, type SyntheticEvent } from 'react'
import { KeyRound, Lock, Pause, Play, Trash2 } from 'lucide-react'
import { WaitProgress } from './progress'

export interface ManagedSource {
  id: string
  kind: string
  label?: string
  xUserId?: string
  handle?: string
  displayName?: string
  network?: string
  address?: string
  feedUrl?: string
  enabled?: boolean
}

export interface DirectXPolicy {
  author_id: string
  version: number
  enabled: boolean
  enabled_since: string | null
  controls: {
    startAt?: string
    endAt?: string
    cooldownSeconds?: number
    purchaseCount?: number
    cap?: {
      asset: string
      amountBaseUnits: string
      scope: 'per_purchase' | 'total'
    }
  }
}

const utcFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
})
const localFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
})

function formatDualTime(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return `${localFormat.format(parsed)} (${utcFormat.format(parsed)} UTC)`
}

function toDatetimeLocalValue(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const offsetMs = date.getTimezoneOffset() * 60_000
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16)
}

function fromDatetimeLocalValue(localValue: string): string | undefined {
  const trimmed = localValue.trim()
  if (!trimmed) return undefined
  const date = new Date(trimmed)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString()
}

function readErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw === 'object' && raw !== null && 'message' in raw && typeof raw.message === 'string') {
    return raw.message
  }
  return fallback
}

export function OwnerBar({
  ownerToken,
  onSetToken,
}: {
  ownerToken: string
  onSetToken: (next: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    const clean = draft.trim()
    if (!clean || /\s/.test(clean)) {
      setError('Enter a valid owner token.')
      return
    }
    setError('')
    setDraft('')
    setEditing(false)
    onSetToken(clean)
  }

  return (
    <section className="owner-bar" aria-label="Owner session">
      <div className="owner-bar-row">
        <span className="owner-bar-status">
          <KeyRound size={16} aria-hidden="true" />
          {ownerToken ? 'Owner mode active (session only)' : 'Public read-only view'}
        </span>
        {ownerToken ? (
          <button
            type="button"
            className="plain-button"
            onClick={() => {
              onSetToken('')
              setEditing(false)
              setError('')
            }}
          >
            <Lock size={15} aria-hidden="true" />
            Lock
          </button>
        ) : (
          <button
            type="button"
            className="plain-button"
            aria-expanded={editing}
            onClick={() => {
              setEditing((prev) => !prev)
              setError('')
            }}
          >
            <KeyRound size={15} aria-hidden="true" />
            {editing ? 'Cancel' : 'Owner unlock'}
          </button>
        )}
      </div>
      {editing && !ownerToken && (
        <form className="setup-form owner-bar-form" onSubmit={submit}>
          <label>
            Owner API token
            <input
              type="password"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value)
              }}
              placeholder="Paste KANTORA_OWNER_API_TOKEN"
              autoComplete="off"
              required
            />
          </label>
          {error && (
            <p className="setup-error" role="alert">
              {error}
            </p>
          )}
          <div className="setup-actions">
            <button className="solid-button" type="submit">
              Unlock owner controls
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

export function SourceOwnerControls({
  source,
  ownerToken,
  onUpdated,
}: {
  source: ManagedSource
  ownerToken: string
  onUpdated: () => void
}) {
  const [pending, setPending] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState('')
  const isEnabled = source.enabled !== false

  async function toggleEnabled() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/' + encodeURIComponent(source.id), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + ownerToken,
        },
        redirect: 'error',
        body: JSON.stringify({ enabled: !isEnabled }),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        setError(readErrorMessage(body, 'Could not update source status.'))
        return
      }
      onUpdated()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setPending(false)
    }
  }

  async function deleteSource() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/' + encodeURIComponent(source.id), {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer ' + ownerToken,
        },
        redirect: 'error',
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        setError(readErrorMessage(body, 'Could not remove source.'))
        return
      }
      onUpdated()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setPending(false)
      setConfirmDelete(false)
    }
  }

  return (
    <div className="source-actions">
      <div className="source-actions-row">
        <button
          type="button"
          className="plain-button"
          disabled={pending}
          onClick={() => {
            void toggleEnabled()
          }}
        >
          {isEnabled ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
          {isEnabled ? 'Pause monitoring' : 'Resume monitoring'}
        </button>
        {confirmDelete ? (
          <div className="inline-row">
            <button
              type="button"
              className="solid-button danger-button"
              disabled={pending}
              onClick={() => {
                void deleteSource()
              }}
            >
              Confirm remove
            </button>
            <button
              type="button"
              className="plain-button"
              disabled={pending}
              onClick={() => {
                setConfirmDelete(false)
              }}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="plain-button"
            disabled={pending}
            onClick={() => {
              setConfirmDelete(true)
            }}
          >
            <Trash2 size={15} aria-hidden="true" />
            Remove
          </button>
        )}
      </div>
      {error && (
        <p className="setup-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

export function DirectXPolicyPanel({
  xUserId,
  ownerToken,
  onUpdated,
}: {
  xUserId: string
  ownerToken: string
  onUpdated: () => void
}) {
  const [policy, setPolicy] = useState<DirectXPolicy | undefined>()
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  const [enabled, setEnabled] = useState(false)
  const [unlimited, setUnlimited] = useState(false)
  const [startAt, setStartAt] = useState('')
  const [endAt, setEndAt] = useState('')
  const [cooldownSeconds, setCooldownSeconds] = useState('')
  const [purchaseCount, setPurchaseCount] = useState('')
  const [capAmount, setCapAmount] = useState('')
  const [capScope, setCapScope] = useState<'total' | 'per_purchase'>('total')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setUnavailable(false)
    fetch('/api/sources/x/' + encodeURIComponent(xUserId) + '/purchase-policy', {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error('HTTP ' + String(response.status))
        }
        const data = (await response.json()) as { policy?: DirectXPolicy }
        if (!controller.signal.aborted && data.policy) {
          const p = data.policy
          setPolicy(p)
          setEnabled(p.enabled)
          const hasAnyControl = Boolean(
            p.controls.startAt ||
              p.controls.endAt ||
              p.controls.cooldownSeconds !== undefined ||
              p.controls.purchaseCount !== undefined ||
              p.controls.cap,
          )
          setUnlimited(p.enabled && !hasAnyControl)
          setStartAt(toDatetimeLocalValue(p.controls.startAt))
          setEndAt(toDatetimeLocalValue(p.controls.endAt))
          setCooldownSeconds(
            p.controls.cooldownSeconds === undefined ? '' : String(p.controls.cooldownSeconds),
          )
          setPurchaseCount(
            p.controls.purchaseCount === undefined ? '' : String(p.controls.purchaseCount),
          )
          setCapAmount(p.controls.cap?.amountBaseUnits ?? '')
          setCapScope(p.controls.cap?.scope ?? 'total')
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setUnavailable(true)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      })
    return () => {
      controller.abort()
    }
  }, [xUserId, revision])

  async function savePolicy(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setError('')
    const payload: Record<string, unknown> = { enabled }
    if (enabled && !unlimited) {
      const startIso = fromDatetimeLocalValue(startAt)
      const endIso = fromDatetimeLocalValue(endAt)
      if (startIso) payload.startAt = startIso
      if (endIso) payload.endAt = endIso
      if (cooldownSeconds.trim()) {
        const val = Number(cooldownSeconds.trim())
        if (!Number.isInteger(val) || val < 0) {
          setError('Cooldown must be a non-negative integer in seconds.')
          return
        }
        payload.cooldownSeconds = val
      }
      if (purchaseCount.trim()) {
        const val = Number(purchaseCount.trim())
        if (!Number.isInteger(val) || val < 0) {
          setError('Purchase count must be a non-negative integer.')
          return
        }
        payload.purchaseCount = val
      }
      if (capAmount.trim()) {
        if (!/^[1-9]\d*$/.test(capAmount.trim())) {
          setError('USDC cap must be a positive integer in base units (1 USDC = 1000000).')
          return
        }
        payload.cap = {
          asset: '0.0.429274',
          amountBaseUnits: capAmount.trim(),
          scope: capScope,
        }
      }
    }

    setSaving(true)
    try {
      const response = await fetch(
        '/api/sources/x/' + encodeURIComponent(xUserId) + '/purchase-policy',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + ownerToken,
          },
          redirect: 'error',
          body: JSON.stringify(payload),
        },
      )
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        setError(readErrorMessage(body, 'Could not save direct purchase policy.'))
        return
      }
      setEditing(false)
      setRevision((v) => v + 1)
      onUpdated()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setSaving(false)
    }
  }

  const controls = policy?.controls ?? {}
  const hasLimits = Boolean(
    controls.startAt ||
      controls.endAt ||
      controls.cooldownSeconds !== undefined ||
      controls.purchaseCount !== undefined ||
      controls.cap,
  )

  return (
    <section className="policy-panel" aria-label="Direct purchase policy">
      <div className="policy-header">
        <strong>Direct X purchase policy</strong>
        {ownerToken && !unavailable && (
          <button
            type="button"
            className="plain-button"
            onClick={() => {
              setEditing((prev) => !prev)
              setError('')
            }}
          >
            {editing ? 'Cancel' : 'Configure policy'}
          </button>
        )}
      </div>
      {loading ? (
        <WaitProgress label="Loading policy…" />
      ) : unavailable ? (
        <p className="policy-muted">Policy endpoint unavailable on this deployment.</p>
      ) : (
        <dl>
          <div>
            <dt>Mode</dt>
            <dd>
              {policy?.enabled
                ? `Direct buy enabled · v${String(policy.version)}`
                : 'Observation only'}
            </dd>
          </div>
          {policy?.enabled_since && (
            <div>
              <dt>Enabled since</dt>
              <dd>{formatDualTime(policy.enabled_since)}</dd>
            </div>
          )}
          {policy?.enabled && !hasLimits && (
            <div>
              <dt>Source limits</dt>
              <dd>Unlimited (Treasury mandate and daily limits still apply)</dd>
            </div>
          )}
          {controls.startAt && (
            <div>
              <dt>Window start</dt>
              <dd>{formatDualTime(controls.startAt)}</dd>
            </div>
          )}
          {controls.endAt && (
            <div>
              <dt>Window end</dt>
              <dd>{formatDualTime(controls.endAt)}</dd>
            </div>
          )}
          {controls.cooldownSeconds !== undefined && (
            <div>
              <dt>Cooldown</dt>
              <dd>{String(controls.cooldownSeconds)}s after confirmed purchase</dd>
            </div>
          )}
          {controls.purchaseCount !== undefined && (
            <div>
              <dt>Max purchases</dt>
              <dd>{String(controls.purchaseCount)}</dd>
            </div>
          )}
          {controls.cap && (
            <div>
              <dt>Monetary cap</dt>
              <dd>
                {controls.cap.amountBaseUnits} base units ({controls.cap.asset},{' '}
                {controls.cap.scope === 'total' ? 'total' : 'per purchase'})
              </dd>
            </div>
          )}
        </dl>
      )}

      {editing && ownerToken && (
        <form
          className="setup-form policy-form"
          onSubmit={(event) => {
            void savePolicy(event)
          }}
        >
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => {
                setEnabled(event.target.checked)
              }}
            />
            <span>Enable direct new-token purchases for this X account</span>
          </label>
          {enabled && (
            <>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={unlimited}
                  onChange={(event) => {
                    setUnlimited(event.target.checked)
                  }}
                />
                <span>Unlimited source mode (rely on Treasury limits only)</span>
              </label>
              {!unlimited && (
                <>
                  <label>
                    Active window start (local time)
                    <input
                      type="datetime-local"
                      value={startAt}
                      onChange={(event) => {
                        setStartAt(event.target.value)
                      }}
                    />
                  </label>
                  <label>
                    Active window end (local time)
                    <input
                      type="datetime-local"
                      value={endAt}
                      onChange={(event) => {
                        setEndAt(event.target.value)
                      }}
                    />
                  </label>
                  <label>
                    Cooldown (seconds)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={cooldownSeconds}
                      onChange={(event) => {
                        setCooldownSeconds(event.target.value)
                      }}
                      placeholder="120"
                    />
                  </label>
                  <label>
                    Max purchase count
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={purchaseCount}
                      onChange={(event) => {
                        setPurchaseCount(event.target.value)
                      }}
                      placeholder="1"
                    />
                  </label>
                  <div className="inline-row">
                    <label>
                      USDC cap (base units, 0.0.429274)
                      <input
                        inputMode="numeric"
                        value={capAmount}
                        onChange={(event) => {
                          setCapAmount(event.target.value)
                        }}
                        placeholder="1000"
                      />
                    </label>
                    <label>
                      Cap scope
                      <select
                        value={capScope}
                        onChange={(event) => {
                          setCapScope(
                            event.target.value === 'per_purchase' ? 'per_purchase' : 'total',
                          )
                        }}
                      >
                        <option value="total">Total</option>
                        <option value="per_purchase">Per purchase</option>
                      </select>
                    </label>
                  </div>
                </>
              )}
            </>
          )}
          {saving && <WaitProgress label="Saving policy…" />}
          {error && (
            <p className="setup-error" role="alert">
              {error}
            </p>
          )}
          <div className="setup-actions">
            <button className="solid-button" type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save policy'}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

export function LinkAttributionPanel({
  xSources,
  walletSources,
  ownerToken,
  onLinked,
}: {
  xSources: readonly ManagedSource[]
  walletSources: readonly ManagedSource[]
  ownerToken: string
  onLinked: () => void
}) {
  const [open, setOpen] = useState(false)
  const [xSourceId, setXSourceId] = useState(xSources[0]?.id ?? '')
  const [walletSourceId, setWalletSourceId] = useState(walletSources[0]?.id ?? '')
  const [provenanceSource, setProvenanceSource] = useState('manual_review')
  const [evidenceUrl, setEvidenceUrl] = useState('')
  const [verificationStatus, setVerificationStatus] = useState<'attested_third_party' | 'unverified'>(
    'attested_third_party',
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!xSourceId && xSources[0]) setXSourceId(xSources[0].id)
  }, [xSourceId, xSources])

  useEffect(() => {
    if (!walletSourceId && walletSources[0]) setWalletSourceId(walletSources[0].id)
  }, [walletSourceId, walletSources])

  if (!ownerToken || xSources.length === 0 || walletSources.length === 0) {
    return null
  }

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/links', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + ownerToken,
        },
        redirect: 'error',
        body: JSON.stringify({
          dataSource: 'live',
          xSourceId,
          walletSourceId,
          verificationStatus,
          provenance: {
            kind: 'third_party_attribution',
            source: provenanceSource.trim() || 'manual_review',
            recordedAt: new Date().toISOString(),
            ...(evidenceUrl.trim() ? { evidenceUrl: evidenceUrl.trim() } : {}),
          },
        }),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        setError(readErrorMessage(body, 'Could not link X account and wallet.'))
        return
      }
      setOpen(false)
      setEvidenceUrl('')
      onLinked()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="source-setup" aria-label="Link X profile and wallet">
      <div className="source-setup-bar">
        <span>Link X profile &amp; wallet attribution</span>
        <button
          type="button"
          className="plain-button source-add"
          aria-expanded={open}
          onClick={() => {
            setOpen((prev) => !prev)
            setError('')
          }}
        >
          {open ? 'Cancel' : 'Link sources'}
        </button>
      </div>
      {open && (
        <div className="setup-panel">
          <form
            className="setup-form"
            onSubmit={(event) => {
              void submit(event)
            }}
          >
            <label>
              X profile
              <select
                value={xSourceId}
                onChange={(event) => {
                  setXSourceId(event.target.value)
                }}
              >
                {xSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.displayName ?? (s.handle ? '@' + s.handle : s.id)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Wallet
              <select
                value={walletSourceId}
                onChange={(event) => {
                  setWalletSourceId(event.target.value)
                }}
              >
                {walletSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label ? `${s.label} (${s.address ?? s.id})` : s.address ?? s.id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Attribution source
              <input
                value={provenanceSource}
                onChange={(event) => {
                  setProvenanceSource(event.target.value)
                }}
                required
              />
            </label>
            <label>
              Evidence URL (optional)
              <input
                type="url"
                value={evidenceUrl}
                onChange={(event) => {
                  setEvidenceUrl(event.target.value)
                }}
                placeholder="https://x.com/... or https://hashscan.io/..."
              />
            </label>
            <label>
              Verification status
              <select
                value={verificationStatus}
                onChange={(event) => {
                  setVerificationStatus(
                    event.target.value === 'unverified' ? 'unverified' : 'attested_third_party',
                  )
                }}
              >
                <option value="attested_third_party">Attested third-party attribution</option>
                <option value="unverified">Unverified</option>
              </select>
            </label>
            {pending && <WaitProgress label="Linking sources…" />}
            {error && (
              <p className="setup-error" role="alert">
                {error}
              </p>
            )}
            <div className="setup-actions">
              <button className="solid-button" type="submit" disabled={pending}>
                {pending ? 'Linking…' : 'Save attribution link'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  )
}

interface ManualImportResponse {
  event?: {
    id: string
    kind?: string
    validationOutcome?: string
    provenance?: string
    summary?: string
  }
  deduplicated?: boolean
}

function outcomeLabel(outcome?: string): string {
  if (outcome === 'verified_announcement') return 'Verified announcement'
  if (outcome === 'confirmed_wallet_swap') return 'Confirmed wallet swap'
  if (outcome === 'ordinary_transfer') return 'Ordinary transfer'
  if (outcome === 'unsupported_claim') return 'Unverified claim'
  return outcome ?? 'Imported event'
}

export function ManualImportPanel({
  ownerToken,
  onImported,
}: {
  ownerToken: string
  onImported: () => void
}) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'x_post' | 'transaction' | 'unverified_text'>('x_post')
  const [postUrl, setPostUrl] = useState('')
  const [network, setNetwork] = useState<'hedera-testnet' | 'ethereum-mainnet' | 'hedera-mainnet'>(
    'hedera-testnet',
  )
  const [txHash, setTxHash] = useState('')
  const [walletAddress, setWalletAddress] = useState('')
  const [noteText, setNoteText] = useState('')
  const [noteUrl, setNoteUrl] = useState('')
  const [assetSymbol, setAssetSymbol] = useState('HBAR')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<ManualImportResponse | undefined>()

  if (!ownerToken) {
    return null
  }

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return

    let payload: Record<string, unknown>
    if (kind === 'x_post') {
      payload = { kind: 'x_post', url: postUrl.trim() }
    } else if (kind === 'transaction') {
      payload = {
        kind: 'transaction',
        network,
        txHash: txHash.trim(),
        ...(walletAddress.trim() ? { walletAddress: walletAddress.trim() } : {}),
      }
    } else {
      payload = {
        kind: 'unverified_text',
        text: noteText.trim(),
        assetSymbol: assetSymbol.trim() || 'HBAR',
        ...(noteUrl.trim() ? { url: noteUrl.trim() } : {}),
      }
    }

    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + ownerToken,
        },
        redirect: 'error',
        body: JSON.stringify(payload),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      const body: unknown = await response.json().catch(() => null)
      if (!response.ok) {
        setError(readErrorMessage(body, 'Could not import record.'))
        return
      }
      if (typeof body === 'object' && body !== null) {
        setResult(body)
      }
      setPostUrl('')
      setTxHash('')
      setNoteText('')
      setNoteUrl('')
      onImported()
    } catch {
      setError('Could not reach the server.')
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="source-setup" aria-label="Manual import">
      <div className="source-setup-bar">
        <span>Import single post, transaction, or manual note</span>
        <button
          type="button"
          className="plain-button source-add"
          aria-expanded={open}
          onClick={() => {
            setOpen((prev) => !prev)
            setError('')
          }}
        >
          {open ? 'Cancel' : 'Manual import'}
        </button>
      </div>
      {open && (
        <div className="setup-panel">
          <form
            className="setup-form"
            onSubmit={(event) => {
              void submit(event)
            }}
          >
            <label>
              Record type
              <select
                value={kind}
                onChange={(event) => {
                  const val = event.target.value
                  setKind(
                    val === 'transaction'
                      ? 'transaction'
                      : val === 'unverified_text'
                        ? 'unverified_text'
                        : 'x_post',
                  )
                  setError('')
                }}
              >
                <option value="x_post">X post URL</option>
                <option value="transaction">Transaction hash</option>
                <option value="unverified_text">Unverified manual note</option>
              </select>
            </label>

            {kind === 'x_post' && (
              <label>
                X post URL
                <input
                  type="url"
                  value={postUrl}
                  onChange={(event) => {
                    setPostUrl(event.target.value)
                  }}
                  placeholder="https://x.com/handle/status/123456789"
                  required
                />
              </label>
            )}

            {kind === 'transaction' && (
              <>
                <label>
                  Network
                  <select
                    value={network}
                    onChange={(event) => {
                      const val = event.target.value
                      setNetwork(
                        val === 'ethereum-mainnet'
                          ? 'ethereum-mainnet'
                          : val === 'hedera-mainnet'
                            ? 'hedera-mainnet'
                            : 'hedera-testnet',
                      )
                    }}
                  >
                    <option value="hedera-testnet">Hedera Testnet</option>
                    <option value="ethereum-mainnet">Ethereum Mainnet</option>
                    <option value="hedera-mainnet">Hedera Mainnet</option>
                  </select>
                </label>
                <label>
                  Transaction ID or hash
                  <input
                    value={txHash}
                    onChange={(event) => {
                      setTxHash(event.target.value)
                    }}
                    placeholder="0x… or 0.0.12345@1796…"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                  />
                </label>
                <label>
                  Observed wallet address (optional if already watched)
                  <input
                    value={walletAddress}
                    onChange={(event) => {
                      setWalletAddress(event.target.value)
                    }}
                    placeholder="0.0.123456 or 0x…"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
              </>
            )}

            {kind === 'unverified_text' && (
              <>
                <label>
                  Observation note (kept unverified in Research)
                  <textarea
                    rows={3}
                    value={noteText}
                    onChange={(event) => {
                      setNoteText(event.target.value)
                    }}
                    placeholder="Manual note without primary source or on-chain proof…"
                    required
                  />
                </label>
                <div className="inline-row">
                  <label>
                    Asset symbol
                    <input
                      value={assetSymbol}
                      onChange={(event) => {
                        setAssetSymbol(event.target.value)
                      }}
                      placeholder="HBAR"
                    />
                  </label>
                  <label>
                    Reference URL (optional)
                    <input
                      type="url"
                      value={noteUrl}
                      onChange={(event) => {
                        setNoteUrl(event.target.value)
                      }}
                      placeholder="https://…"
                    />
                  </label>
                </div>
              </>
            )}

            {pending && <WaitProgress label="Importing record…" />}
            {error && (
              <p className="setup-error" role="alert">
                {error}
              </p>
            )}
            <div className="setup-actions">
              <button className="solid-button" type="submit" disabled={pending}>
                {pending ? 'Importing…' : 'Import record'}
              </button>
            </div>
          </form>

          {result?.event && (
            <div className="import-result" role="status">
              <p>
                <strong>{result.deduplicated ? 'Existing event opened' : 'Imported'}</strong> ·{' '}
                {outcomeLabel(result.event.validationOutcome)}{' '}
                · <a href={'#/events/' + encodeURIComponent(result.event.id)}>Open in Activity</a>
              </p>
              {result.event.summary && <p className="policy-muted">{result.event.summary}</p>}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

