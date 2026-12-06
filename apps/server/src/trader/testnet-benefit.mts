import { readObject } from '../../../../packages/contracts/src/canonical-json.mts';

const tickerUrl = 'https://api.kraken.com/0/public/Ticker?pair=HBARUSD,USDCUSD';
const referencePool = '0x5d88708c69eab3a5f6939b6d987eaef1213fadb2704ba28e39d90968f1b7c49d';
const executionPool = '0x80a50f005517ff37550a9315fd8cd790b2bd1860';
const maxAgeMs = 45_000;

function units(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) throw new TypeError('Invalid amount');
  return BigInt(value);
}

function priceUnits(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d{1,12}(?:\.\d{1,12})?$/.test(value)) throw new TypeError('Invalid price');
  const [whole, fraction = ''] = value.split('.');
  return units(`${whole}${fraction.padEnd(12, '0')}`.replace(/^0+/, ''));
}

function checkQuote(value: unknown, chainId: number, pool: string, now: number) {
  const quote = readObject(value, 'quote');
  const route = readObject(quote.route, 'quote route');
  const quoteTime = typeof quote.observedAt === 'string' ? Date.parse(quote.observedAt) : NaN;
  if (route.chainId !== chainId || route.poolId !== pool || readObject(route.input, 'input').decimals !== 6
    || readObject(route.output, 'output').decimals !== 8 || quote.amountInBaseUnits !== '1000'
    || !Number.isFinite(quoteTime) || quoteTime > now || now - quoteTime >= maxAgeMs) {
    throw new Error('Unexpected quote or stale block');
  }
  return { quote, quoteTime };
}

export function createTestnetBenefitEstimator(options: {
  eventId: string;
  commitment: string;
  maxReferenceShortfallBps: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}) {
  const { eventId, commitment, maxReferenceShortfallBps } = options;
  if (!eventId.startsWith('evt:hedera:live:') || !commitment.trim()
    || !Number.isInteger(maxReferenceShortfallBps) || maxReferenceShortfallBps < 0 || maxReferenceShortfallBps >= 10_000) {
    throw new Error('Set the approved event ID, reward commitment evidence and quote guard');
  }
  const nowMs = options.nowMs ?? Date.now;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const minReferenceBps = BigInt(10_000 - maxReferenceShortfallBps);

  return async (value: unknown) => {
    const now = nowMs();
    const input = readObject(value, 'estimate input');
    const researchPrice = units(input.priceBaseUnits);
    if (input.eventId !== eventId || input.outputAsset !== '0.0.15058' || input.paymentAsset !== '0.0.429274'
      || researchPrice > 50_000n) throw new Error('Outside the approved testnet run');
    const snapshots = readObject(input.snapshots, 'snapshots');
    const reference = checkQuote(snapshots.reference, 11155111, referencePool, now);
    const swap = checkQuote(snapshots.saucerSwap, 296, executionPool, now);
    const output = units(swap.quote.amountOutBaseUnits);
    const fee = readObject(swap.quote.fee, 'swap fee');
    if (output * 10_000n < units(reference.quote.amountOutBaseUnits) * minReferenceBps
      || units(input.minimumOutBaseUnits) !== output * 9_800n / 10_000n
      || fee.asset !== 'HBAR' || units(fee.amountBaseUnits) > 50_000_000n) {
      throw new Error('Quote is outside the approved price or fee guards');
    }

    const response = await fetchImpl(tickerUrl, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('Kraken ticker unavailable');
    const observed = Date.parse(response.headers.get('date') ?? '');
    const age = nowMs() - observed;
    if (!Number.isFinite(age) || age < -2_000 || age >= maxAgeMs) throw new Error('Stale Kraken response');
    const ticker = readObject(await response.json() as unknown, 'Kraken ticker');
    if (!Array.isArray(ticker.error) || ticker.error.length !== 0) throw new Error('Kraken ticker unavailable');
    const prices = readObject(ticker.result, 'Kraken prices');
    const bids = readObject(prices.HBARUSD, 'HBAR/USD').b;
    const asks = readObject(prices.USDCUSD, 'USDC/USD').a;
    if (!Array.isArray(bids) || !Array.isArray(asks)) throw new Error('Kraken prices unavailable');
    const bid = priceUnits(bids[0]);
    const ask = priceUnits(asks[0]);
    const toWhbar = (usdcBaseUnits: bigint) => (usdcBaseUnits * ask * 100n + bid - 1n) / bid;
    const validUntil = Math.min(reference.quoteTime, swap.quoteTime, observed) + maxAgeMs;
    if (validUntil <= nowMs()) throw new Error('Estimate expired');

    return {
      eventId,
      outputAsset: '0.0.15058',
      minimumOutBaseUnits: String(input.minimumOutBaseUnits),
      grossBenefitBaseUnits: '200000000',
      researchCostBaseUnits: toWhbar(researchPrice).toString(),
      executionCostBaseUnits: (toWhbar(1_000n) + 60_000_000n).toString(),
      validUntil: new Date(validUntil).toISOString(),
      evidence: `Conditional 2 test HBAR reward (${commitment}). ${tickerUrl} at ${new Date(observed).toISOString()}. HBAR/USD bid ${String(bids[0])}, USDC/USD ask ${String(asks[0])}. Combined fee cap 0.6 test HBAR.`,
    };
  };
}
