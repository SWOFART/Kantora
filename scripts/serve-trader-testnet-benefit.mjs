import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { env } from 'node:process';

import { createTestnetBenefitEstimator } from '../apps/server/src/trader/testnet-benefit.mts';

const token = env.KANTORA_BENEFIT_API_TOKEN;
if (!token) throw new Error('Set the benefit bearer token');
const tokenHash = (value) => createHash('sha256').update(value).digest();
const authorized = tokenHash(`Bearer ${token}`);
const estimate = createTestnetBenefitEstimator({
  eventId: env.KANTORA_TESTNET_BENEFIT_EVENT_ID ?? '',
  commitment: env.KANTORA_TESTNET_REWARD_EVIDENCE ?? '',
  maxReferenceShortfallBps: Number(env.KANTORA_TESTNET_MAX_REFERENCE_SHORTFALL_BPS ?? 2000),
});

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
