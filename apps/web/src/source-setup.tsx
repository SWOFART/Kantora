import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { WaitProgress } from './progress'

export const sourceSetup = {
  wallets: {action: 'Add wallet', endpoint: 'wallet'},
  x: {action: 'Add X account', endpoint: 'x'},
  news: {action: 'Add news feed', endpoint: 'feed'},
} as const

export type SourceGroup = keyof typeof sourceSetup
export const coindeskFeed = 'https://www.coindesk.com/arc/outboundfeeds/rss/'

export function SourceSetup({group, open, feedAdded, onCancel, onAdded}: {
  group: SourceGroup; open: boolean; feedAdded: boolean; onCancel: () => void; onAdded: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const config = sourceSetup[group]
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (open) form.current?.querySelector<HTMLElement>('input, select:not(:disabled), button')?.focus({preventScroll: true})
  }, [open])

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || (group === 'news' && feedAdded)) return
    const fields = new FormData(event.currentTarget)
    function value(name: string) {
      const field = fields.get(name)
      return typeof field === 'string' ? field.trim() : ''
    }
    const token = value('ownerToken')
    if (!token || /\s/.test(token)) {
      setError('Enter your owner token.')
      return
    }
    const body = group === 'wallets'
      ? {network: value('network'), address: value('address')}
      : group === 'x'
        ? {handle: value('handle'), xUserId: value('xUserId')}
        : {provider: 'coindesk_rss', feedUrl: coindeskFeed, label: 'CoinDesk Official RSS'}
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/sources/' + config.endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
        redirect: 'error',
        body: JSON.stringify(body),
      })
      if (response.status === 401 || response.status === 403) {
        setError('Owner access required. Check your token and try again.')
        return
      }
      if (!response.ok) {
        const problem: unknown = await response.json().catch(() => null)
        const message = typeof problem === 'object' && problem !== null && 'message' in problem &&
          typeof problem.message === 'string' ? problem.message : undefined
        setError(response.status === 400 && message ? message : 'Could not add this source. Try again.')
        return
      }
      onAdded()
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setPending(false)
    }
  }

  return <section className="setup-panel" aria-label={config.action}>
    <form ref={form} className="setup-form" onSubmit={event => { void submit(event) }}>
      {group === 'wallets' && <>
        <label>Blockchain
          <select name="network" defaultValue="hedera-testnet" required>
            <option value="hedera-testnet">Hedera Testnet</option>
          </select>
        </label>
        <label>Wallet address or account ID
          <input name="address" placeholder="0.0.123456 or 0x…" autoCapitalize="off" autoCorrect="off" spellCheck={false} required/>
        </label>
      </>}
      {group === 'x' && <>
        <label>X handle
          <input name="handle" placeholder="@account" autoCapitalize="off" autoCorrect="off" spellCheck={false} required/>
        </label>
        <label>Numeric X account ID
          <input name="xUserId" inputMode="numeric" pattern="[1-9][0-9]{0,24}" placeholder="123456789" required/>
        </label>
      </>}
      {group === 'news' && <label>RSS feed
        <select name="feed" disabled={feedAdded}>
          <option value={coindeskFeed}>CoinDesk RSS{feedAdded ? ' · Already added' : ''}</option>
        </select>
      </label>}
      {!(group === 'news' && feedAdded) && <label>Owner token
        <input name="ownerToken" type="password" autoComplete="off" required/>
      </label>}
      {pending && <WaitProgress label="Adding source…"/>}
      {error && <p className="setup-error" role="alert">{error}</p>}
      <div className="setup-actions">
        <button type="button" className="plain-button" onClick={() => {form.current?.reset(); setError(''); onCancel()}} disabled={pending}>{group === 'news' && feedAdded ? 'Close' : 'Cancel'}</button>
        {!(group === 'news' && feedAdded) && <button className="solid-button" disabled={pending}>{pending ? 'Adding…' : config.action}</button>}
      </div>
    </form>
  </section>
}
