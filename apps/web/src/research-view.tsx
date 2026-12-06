import { useState } from 'react'
import { ArrowUpRight, Copy } from 'lucide-react'
import type { ResearchSignalOffer } from '../../../packages/contracts/src/research-x402.mts'
import { useAPI } from './api'
import { WaitProgress } from './progress'
import { Empty, Expandable, Fields } from './ui-primitives'
import { date, networkName } from './watch-data'

function formatPrice(offer: ResearchSignalOffer) {
  const unit = offer.network === 'hedera-testnet' && offer.paymentAsset === '0.0.429274' ? 'USDC'
    : offer.paymentAsset === 'HBAR' ? 'HBAR' : undefined
  if (!unit) return `${offer.priceBaseUnits} base units · ${offer.paymentAsset}`
  const decimals = unit === 'USDC' ? 6 : 8
  const digits = offer.priceBaseUnits.padStart(decimals + 1, '0')
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return digits.slice(0, -decimals) + (fraction ? '.' + fraction : '') + ' ' + unit
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

function Offer({offer, headline, x402Ready}: {offer: ResearchSignalOffer; headline?: string; x402Ready: boolean}) {
  const [copyStatus, setCopyStatus] = useState('')
  const command = [
    'KANTORA_API_URL=' + shellQuote(window.location.origin + '/api'),
    'OFFER_ID=' + shellQuote(offer.offerId),
    'X402_MAX_PRICE_BASE_UNITS=' + shellQuote(offer.priceBaseUnits),
    'X402_EXPECTED_RECIPIENT=' + shellQuote(offer.recipient),
    'node scripts/x402-buy-signal.mjs',
  ].join(' \\\n  ')
  const expiry = Date.parse(offer.expiresAt)

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command)
      setCopyStatus('Command copied.')
    } catch {
      setCopyStatus('Select and copy the command above.')
    }
  }

  return <article className="offer-card">
    <div className="offer-heading">
      <div>
        <p>{offer.asset.symbol} · {networkName(offer.network)}</p>
        <h2>{headline ?? offer.topic.replaceAll('-', ' ')}</h2>
      </div>
      <strong>{formatPrice(offer)}</strong>
    </div>
    <a className="external" href={'#/events/' + encodeURIComponent(offer.eventId)}>View source event<ArrowUpRight size={15} aria-hidden="true"/></a>
    <Expandable title={x402Ready ? 'Buy with x402' : 'Offer details'}>
      <Fields items={[
        ['Payment network', networkName(offer.network)],
        ['Payment recipient', offer.recipient],
        ['Offer expires', <time dateTime={offer.expiresAt}>{date(offer.expiresAt)}</time>],
      ]}/>
      {x402Ready && expiry > Date.now() ? <div className="offer-payment">
        <p>Run the Kantora buyer from the project checkout with your funded Hedera Testnet wallet. The client returns the signed signal and payment receipt.</p>
        <pre><code>{command}</code></pre>
        <div className="offer-actions">
          <button type="button" className="plain-button" onClick={() => { void copyCommand() }}><Copy size={15} aria-hidden="true"/>Copy command</button>
          <a className="external" href="https://github.com/SWOFART/Kantora/blob/main/docs/research-api-handoff.md#external-x402-v2-buyer-flow-x402hedera--blocky402" target="_blank" rel="noreferrer">Buyer setup<ArrowUpRight size={14} aria-hidden="true"/></a>
          <a className="external" href="/llms.txt">x402 API guide<ArrowUpRight size={14} aria-hidden="true"/></a>
        </div>
        {copyStatus && <p role="status">{copyStatus}</p>}
      </div> : <p className="offer-payment">{x402Ready ? 'This offer has expired.' : 'x402 checkout is unavailable.'}</p>}
    </Expandable>
  </article>
}

export function ResearchView() {
  const result = useAPI<{offers: ResearchSignalOffer[]; x402Version: number | null}>('/research/offers')
  const events = useAPI<{events: {id: string; summary?: string}[]}>('/events')
  if (result.loading) return <WaitProgress label="Loading signal offers…"/>
  if (!result.data) return <Empty error>Research offers are unavailable on this deployment.</Empty>
  const offers = result.data.offers.filter(offer => offer.dataSource === 'live' && Date.parse(offer.expiresAt) > Date.now())
  const x402Ready = result.data.x402Version === 2
  const headlines = new Map(events.data?.events.map(event => [event.id, event.summary]))

  return <div className="stack research-offers">
    <p className="section-description">Buy signed market signals from Kantora Research on Hedera Testnet.</p>
    {!offers.length && <Empty>{x402Ready ? 'No live signal offers are available yet.' : 'x402 checkout is unavailable on this deployment.'}</Empty>}
    {offers.map(offer => <Offer key={offer.offerId} offer={offer} headline={headlines.get(offer.eventId)} x402Ready={x402Ready}/>)}
  </div>
}
