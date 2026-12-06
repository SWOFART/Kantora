import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { WaitProgress } from './progress'

export const sourceSetup = {
  wallets: {action: 'Add wallet', endpoint: 'wallet'},
  x: {action: 'Add X account', endpoint: 'x'},
  news: {action: 'Add news feed', endpoint: 'feed'},
} as const

export type SourceGroup = keyof typeof sourceSetup
export const coindeskFeed = 'https://www.coindesk.com/arc/outboundfeeds/rss/'

export function SourceSetup({
  group,
  open,
  feedAdded,
  ownerToken,
  xAutoResolve = false,
  onCancel,
  onAdded,
}: {
  group: SourceGroup
  open: boolean
  feedAdded: boolean
  ownerToken?: string
  xAutoResolve?: boolean
  onCancel: () => void
  onAdded: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [newsMode, setNewsMode] = useState<'coindesk' | 'custom'>(feedAdded ? 'custom' : 'coindesk')
  const config = sourceSetup[group]
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (open) {
      setNewsMode(feedAdded ? 'custom' : 'coindesk')
      form.current?.querySelector<HTMLElement>('input, select:not(:disabled), button')?.focus({ preventScroll: true })
    }
  }, [open, feedAdded])

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const fields = new FormData(event.currentTarget)
    function value(name: string) {
      const field = fields.get(name)
      return typeof field === 'string' ? field.trim() : ''
    }
    const token = ownerToken?.trim() || value('ownerToken')
    if (!token || /\s/.test(token)) {
      setError('Enter your owner token.')
      return
    }
    let body: Record<string, unknown>
    if (group === 'wallets') {
      body = { network: value('network'), address: value('address') }
    } else if (group === 'x') {
      const xUserId = value('xUserId')
      body = xUserId ? { handle: value('handle'), xUserId } : { handle: value('handle') }
    } else if (newsMode === 'coindesk') {
      body = { provider: 'coindesk_rss', feedUrl: coindeskFeed, label: 'CoinDesk Official RSS' }
    } else {
      body = {
        provider: 'official_feed',
        feedUrl: value('customFeedUrl'),
        ...(value('customFeedLabel') ? { label: value('customFeedLabel') } : {}),
      }
    }

    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/' + config.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        redirect: 'error',
        body: JSON.stringify(body),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const problem: unknown = await response.json().catch(() => null)
        const message =
          typeof problem === 'object' &&
          problem !== null &&
          'message' in problem &&
          typeof problem.message === 'string'
            ? problem.message
            : undefined
        setError(message ?? 'Could not add this source. Try again.')
        return
      }
      form.current?.reset()
      onAdded()
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="setup-panel" aria-label={config.action}>
      <form
        ref={form}
        className="setup-form"
        onSubmit={(event) => {
          void submit(event)
        }}
      >
        {group === 'wallets' && (
          <>
            <label>
              Blockchain
              <select name="network" defaultValue="hedera-testnet" required>
                <option value="hedera-testnet">Hedera Testnet</option>
                <option value="ethereum-mainnet">Ethereum Mainnet</option>
              </select>
            </label>
            <label>
              Wallet address or account ID
              <input
                name="address"
                placeholder="0.0.123456 or 0x…"
                pattern="(0\.0\.[1-9][0-9]*|0x[a-fA-F0-9]{40})"
                title="Hedera account ID (0.0.123456) or Ethereum address (0x...)"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </label>
          </>
        )}
        {group === 'x' && (
          <>
            <label>
              X handle
              <input
                name="handle"
                placeholder="@account"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </label>
            <label>
              Numeric X account ID{xAutoResolve ? ' (optional — auto-resolved from handle)' : ''}
              <input
                name="xUserId"
                inputMode="numeric"
                pattern="[1-9][0-9]{0,24}"
                placeholder={xAutoResolve ? 'Optional — resolved from @handle' : '123456789'}
                required={!xAutoResolve}
              />
            </label>
          </>
        )}
        {group === 'news' && (
          <>
            <label>
              Feed type
              <select
                name="feedMode"
                value={newsMode}
                onChange={(event) => {
                  setNewsMode(event.target.value === 'custom' ? 'custom' : 'coindesk')
                }}
              >
                <option value="coindesk" disabled={feedAdded}>
                  CoinDesk RSS{feedAdded ? ' · Already added' : ''}
                </option>
                <option value="custom">Custom Web3 / DAO RSS feed</option>
              </select>
            </label>
            {newsMode === 'custom' && (
              <>
                <label>
                  Feed URL
                  <input
                    name="customFeedUrl"
                    type="url"
                    placeholder="https://gov.uniswap.org/latest.rss"
                    required
                  />
                </label>
                <label>
                  Feed label (optional)
                  <input name="customFeedLabel" placeholder="Uniswap DAO Governance" />
                </label>
              </>
            )}
          </>
        )}
        {!ownerToken && (
          <label>
            Owner token
            <input name="ownerToken" type="password" autoComplete="off" required />
          </label>
        )}
        {pending && <WaitProgress label="Adding source…" />}
        {error && (
          <p className="setup-error" role="alert">
            {error}
          </p>
        )}
        <div className="setup-actions">
          <button
            type="button"
            className="plain-button"
            onClick={() => {
              form.current?.reset()
              setError('')
              onCancel()
            }}
            disabled={pending}
          >
            Cancel
          </button>
          <button className="solid-button" disabled={pending}>
            {pending ? 'Adding…' : config.action}
          </button>
        </div>
      </form>
    </section>
  )
}
