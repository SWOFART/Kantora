import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { WaitProgress } from './progress'

export const sourceSetup = {
  wallets: {action: 'Add wallet', endpoint: 'wallet'},
  x: {action: 'Add X account', endpoint: 'x'},
  news: {action: 'Add news feed', endpoint: 'feed'},
} as const

export type SourceGroup = keyof typeof sourceSetup
const coindeskFeed = 'https://www.coindesk.com/arc/outboundfeeds/rss/'

export function SourceSetup({
  group,
  open,
  wallet,
  xAutoResolve = false,
  onCancel,
  onAdded,
}: {
  group: SourceGroup
  open: boolean
  wallet?: {address: string; label: string}
  xAutoResolve?: boolean
  onCancel: () => void
  onAdded: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const config = sourceSetup[group]
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (open) {
      form.current?.querySelector<HTMLElement>('input, select:not(:disabled), button')?.focus({ preventScroll: wallet === undefined })
    }
  }, [open, wallet])

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const fields = new FormData(event.currentTarget)
    function value(name: string) {
      const field = fields.get(name)
      return typeof field === 'string' ? field.trim() : ''
    }
    let body: Record<string, unknown>
    if (group === 'wallets') {
      const label = value('label')
      body = { network: 'ethereum-mainnet', address: value('address'), ...(label ? {label} : {}) }
    } else if (group === 'x') {
      const xUserId = value('xUserId')
      body = xUserId ? { handle: value('handle'), xUserId } : { handle: value('handle') }
    } else {
      const feedUrl = value('feedUrl')
      const label = value('feedLabel')
      const isCoinDesk = feedUrl.replace(/\/$/, '') === coindeskFeed.slice(0, -1)
      body = {
        provider: isCoinDesk ? 'coindesk_rss' : 'official_feed',
        feedUrl: isCoinDesk ? coindeskFeed : feedUrl,
        ...(label ? { label } : {}),
      }
    }

    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/' + config.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kantora-Admin': '1' },
        redirect: 'error',
        body: JSON.stringify(body),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Your operator session ended. Sign in again.')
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
              Ethereum Mainnet address
              <input
                name="address"
                defaultValue={wallet?.address}
                placeholder="0x…"
                pattern="0x[a-fA-F0-9]{40}"
                title="Ethereum address starting with 0x and followed by 40 hexadecimal characters"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </label>
            <label>Label (optional)<input name="label" defaultValue={wallet?.label} /></label>
            <p className="source-form-note">Monitoring reads public chain data. Trades use testnets.</p>
          </>
        )}
        {group === 'x' && (
          <>
            <label>
              X handle
              <input
                name="handle"
                placeholder="Account handle"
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
                placeholder={xAutoResolve ? 'Resolved from the handle' : '123456789'}
                required={!xAutoResolve}
              />
            </label>
          </>
        )}
        {group === 'news' && (
          <>
            <label>
              Research feed URL
              <input name="feedUrl" type="url" placeholder="https://gov.uniswap.org/latest.rss" required />
            </label>
            <label>
              Publisher (optional)
              <input name="feedLabel" placeholder="Uniswap Governance" />
            </label>
          </>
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
