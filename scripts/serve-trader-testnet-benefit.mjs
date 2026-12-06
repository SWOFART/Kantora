import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { env } from 'node:process';

const krakenTicker = 'https://api.kraken.com/0/public/Ticker?pair=HBARUSD,USDCUSD';
const eventId = env.KANTORA_TESTNET_BENEFIT_EVENT_ID;
const token = env.KANTORA_BENEFIT_API_TOKEN;
const commitment = env.KANTORA_TESTNET_REWARD_EVIDENCE;
const tokenHash = (value) => createHash('sha256').update(value).digest();
const referencePool = '0x5d88708c69eab3a5f6939b6d987eaef1213fadb2704ba28e39d90968f1b7c49d';
const executionPool = '0x80a50f005517ff37550a9315fd8cd790b2bd1860';
const maxAgeMs = 45_000;
const rewardBaseUnits = 200_000_000n;
const feeCapBaseUnits = 60_000_000n;

if (!eventId?.startsWith('evt:hedera:live:') || !token || !commitment?.trim()) {
  throw new Error('Set the approved event ID, bearer token and reward commitment evidence');
}
const authorized = tokenHash(`Bearer ${token}`);

function units(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) throw new TypeError('Invalid amount');
  return BigInt(value);
}

function priceUnits(value) {
  if (typeof value !== 'string' || !/^\d{1,12}(?:\.\d{1,12})?$/.test(value)) throw new TypeError('Invalid price');
  const [whole, fraction = ''] = value.split('.');
  return units(`${whole}${fraction.padEnd(12, '0')}`.replace(/^0+/, ''));
}

function checkQuote(quote, chainId, pool, now) {
  const quoteTime = Date.parse(quote.observedAt);
  if (quote.route.chainId !== chainId || quote.route.poolId !== pool || quote.route.input.decimals !== 6
    || quote.route.output.decimals !== 8 || quote.amountInBaseUnits !== '1000'
    || !Number.isFinite(quoteTime) || quoteTime > now || now - quoteTime >= maxAgeMs) {
    throw new Error('Unexpected quote or stale block');
  }
  return quoteTime;
}

async function estimate(input) {
  const now = Date.now();
  if (input.eventId !== eventId || input.outputAsset !== '0.0.15058' || input.paymentAsset !== '0.0.429274'
    || units(input.priceBaseUnits) > 50_000n) throw new Error('Outside the approved testnet run');
  const { reference, saucerSwap } = input.snapshots;
  const refTime = checkQuote(reference, 11155111, referencePool, now);
  const execTime = checkQuote(saucerSwap, 296, executionPool, now);
  const output = units(saucerSwap.amountOutBaseUnits);
  if (output * 10_000n < units(reference.amountOutBaseUnits) * 8_000n
    || units(input.minimumOutBaseUnits) !== output * 9_800n / 10_000n
    || saucerSwap.fee.asset !== 'HBAR' || units(saucerSwap.fee.amountBaseUnits) > 50_000_000n) {
    throw new Error('Quote is outside the approved price or fee guards');
  }

  const response = await globalThis.fetch(krakenTicker, {
    cache: 'no-store', redirect: 'error', signal: globalThis.AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('Kraken ticker unavailable');
  const observed = Date.parse(response.headers.get('date') ?? '');
  const age = Date.now() - observed;
  if (!Number.isFinite(age) || age < -2_000 || age >= maxAgeMs) throw new Error('Stale Kraken response');
  const ticker = await response.json();
  if (ticker.error?.length !== 0) throw new Error('Kraken ticker unavailable');
  const bid = priceUnits(ticker.result.HBARUSD.b[0]);
  const ask = priceUnits(ticker.result.USDCUSD.a[0]);
  const toWhbar = (usdcBaseUnits) => (usdcBaseUnits * ask * 100n + bid - 1n) / bid;
  const validUntil = Math.min(refTime, execTime, observed) + maxAgeMs;
  if (validUntil <= Date.now()) throw new Error('Estimate expired');

  return {
    eventId,
    outputAsset: input.outputAsset,
    minimumOutBaseUnits: input.minimumOutBaseUnits,
    grossBenefitBaseUnits: rewardBaseUnits.toString(),
    researchCostBaseUnits: toWhbar(units(input.priceBaseUnits)).toString(),
    executionCostBaseUnits: (toWhbar(1_000n) + feeCapBaseUnits).toString(),
    validUntil: new Date(validUntil).toISOString(),
    evidence: `Conditional 2 test HBAR reward (${commitment}). ${krakenTicker} at ${new Date(observed).toISOString()}. HBAR/USD bid ${ticker.result.HBARUSD.b[0]}, USDC/USD ask ${ticker.result.USDCUSD.a[0]}. Combined fee cap 0.6 test HBAR.`,
  };
}

const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  if (request.method !== 'POST' || request.url !== '/trader/benefit') return send(404, { code: 'NOT_FOUND' });
  if (!timingSafeEqual(tokenHash(request.headers.authorization ?? ''), authorized)) {
    return send(401, { code: 'UNAUTHORIZED' });
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk.toString('utf8');
      if (body.length > 16_384) return send(413, { code: 'REQUEST_TOO_LARGE' });
    }
    return send(200, await estimate(JSON.parse(body)));
  } catch {
    return send(422, { code: 'EXPECTED_BENEFIT_UNAVAILABLE' });
  }
});

server.listen(Number(env.KANTORA_TESTNET_BENEFIT_PORT ?? '4110'), '127.0.0.1');
