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

const topics: Record<string, string> = {
  'confirmed-wallet-swap': 'Confirmed wallet swap',
  'official-announcement': 'Official announcement',
}

function Offer({offer, x402Ready}: {offer: ResearchSignalOffer; x402Ready: boolean}) {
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
        <p>{networkName(offer.network)} · Expires <time dateTime={offer.expiresAt}>{date(offer.expiresAt)}</time></p>
        <h2>{offer.asset.symbol} · {topics[offer.topic] ?? offer.topic}</h2>
      </div>
      <strong>{formatPrice(offer)}</strong>
    </div>
    <Expandable title={x402Ready ? 'Connect an agent or buy from the CLI' : 'Offer details'}>
      <Fields items={[
        ['Payment network', networkName(offer.network)],
        ['Payment recipient', offer.recipient],
        ['Signal validity', String(offer.validitySeconds) + ' seconds'],
      ]}/>
      {x402Ready && expiry > Date.now() ? <div className="offer-payment">
        <p>Run this command from the Kantora repository with a funded Hedera testnet account. Set the buyer account and key as shown in the setup guide.</p>
        <pre><code>{command}</code></pre>
        <div className="offer-actions">
          <button type="button" className="plain-button" onClick={() => { void copyCommand() }}><Copy size={15} aria-hidden="true"/>Copy command</button>
          <a className="external" href="https://github.com/SWOFART/Kantora/blob/main/docs/research-api-handoff.md#external-x402-v2-buyer-flow-x402hedera--x402org" target="_blank" rel="noreferrer">GitHub buyer setup<ArrowUpRight size={14} aria-hidden="true"/></a>
        </div>
        {copyStatus && <p role="status">{copyStatus}</p>}
      </div> : <p className="offer-payment">{x402Ready ? 'This offer has expired.' : 'x402 checkout is unavailable.'}</p>}
    </Expandable>
  </article>
}

export function ResearchView() {
  const result = useAPI<{offers: ResearchSignalOffer[]; x402Version: number | null}>('/research/offers')
  const x402Ready = result.data?.x402Version === 2
  const offers = result.data?.offers.filter(offer => offer.dataSource === 'live' && Date.parse(offer.expiresAt) > Date.now()) ?? []

  return <div className="stack research-offers">
    <section className="buyer-intro" aria-label="How to buy">
      <p>Browse offers freely. Each offer shows the asset, topic, testnet price and expiration. Your agent or CLI pays via x402 to receive the analysis, source evidence and Ed25519 signature.</p>
      <div className="offer-actions">
        <a className="plain-button" href="/llms.txt">x402 API guide<ArrowUpRight size={14} aria-hidden="true"/></a>
        <a className="external" href="#/agents/research.kantora.eth">Verify Research on ENS<ArrowUpRight size={14} aria-hidden="true"/></a>
      </div>
    </section>
    {result.loading ? <WaitProgress label="Loading signal offers…"/>
      : !result.data ? <Empty error>Research offers are unavailable. Try again shortly.</Empty>
      : !offers.length ? <Empty>{x402Ready ? 'No active offers. Check back after the next research cycle.' : 'x402 checkout is currently unavailable.'}</Empty>
      : offers.map(offer => <Offer key={offer.offerId} offer={offer} x402Ready={x402Ready}/>)}
  </div>
}
