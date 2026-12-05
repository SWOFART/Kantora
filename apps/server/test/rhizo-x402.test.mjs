import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { PrivateKey } from '@x402/hedera';
import {
  DEFAULT_BLOCKY402_TESTNET_FEE_PAYER,
} from '../src/research/blocky402-facilitator.mts';
import { labeledRhizoEvaluationSet } from '../src/research/evaluation-dataset.mts';
import {
  DEFAULT_RHIZO_ENDPOINT_URL,
  DEFAULT_RHIZO_MODEL,
  buildRhizoInputEnvelope,
  createRhizoHttpProvider,
  evaluateLabeledEvents,
} from '../src/research/rhizo-inference.mts';
import { validateResearchRuntimeConfig } from '../src/research/runtime-bootstrap.mts';

function buildRhizo402ChallengeHeader(overrides = {}) {
  return encodePaymentRequiredHeader({
    x402Version: 2,
    error: 'Payment required',
    resource: {
      url: DEFAULT_RHIZO_ENDPOINT_URL,
      description: 'OpenAI-compatible chat completion',
      mimeType: 'application/json',
    },
    accepts: overrides.accepts ?? [
      {
        scheme: 'exact',
        network: 'hedera:testnet',
        asset: '0.0.429274',
        amount: '3000',
        payTo: '0.0.11716689',
        maxTimeoutSeconds: 120,
        extra: { feePayer: DEFAULT_BLOCKY402_TESTNET_FEE_PAYER },
      },
      {
        scheme: 'exact',
        network: 'hedera:testnet',
        asset: '0.0.0',
        amount: '6953598',
        payTo: '0.0.11716689',
        maxTimeoutSeconds: 120,
        extra: { feePayer: DEFAULT_BLOCKY402_TESTNET_FEE_PAYER },
      },
    ],
  });
}

test('Rhizo HTTP provider automatically pays HTTP 402 challenges via @x402/hedera, parses fenced JSON, and records settled cost + txIds', async () => {
  const payerKey = PrivateKey.generateECDSA();
  let totalCalls = 0;
  let paidCalls = 0;
  let challengeCalls = 0;

  const provider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: 'HBAR',
    defaultCostBaseUnits: '0',
    x402Payment: {
      hederaAccountId: '0.0.901111',
      hederaPrivateKey: payerKey.toStringRaw(),
      network: 'hedera:testnet',
      preferredAsset: 'HBAR',
      maxPaymentBaseUnits: '10000000',
    },
    fetchImpl: (_url, init) => {
      totalCalls += 1;
      const headers = new globalThis.Headers(init?.headers);
      const paymentSig = headers.get('payment-signature');

      if (!paymentSig) {
        challengeCalls += 1;
        return Promise.resolve(
          new globalThis.Response(JSON.stringify({ error: 'Payment required' }), {
            status: 402,
            headers: {
              'content-type': 'application/json',
              'payment-required': buildRhizo402ChallengeHeader(),
            },
          }),
        );
      }

      paidCalls += 1;
      const decodedSig = decodePaymentSignatureHeader(paymentSig);
      assert.equal(decodedSig.x402Version, 2);
      assert.equal(decodedSig.accepted.network, 'hedera:testnet');
      assert.equal(decodedSig.accepted.asset, '0.0.0');
      assert.equal(decodedSig.accepted.amount, '6953598');
      assert.equal(decodedSig.accepted.payTo, '0.0.11716689');
      assert.equal(typeof decodedSig.payload.transaction, 'string');
      assert.ok(decodedSig.payload.transaction.length > 20);

      const reqBody = JSON.parse(String(init?.body ?? '{}'));
      const eventData = JSON.parse(reqBody.messages[1].content);
      const outcome =
        eventData.validationOutcome === 'verified_announcement' ||
        eventData.validationOutcome === 'confirmed_wallet_swap'
          ? 'BUY'
          : 'INSUFFICIENT_EVIDENCE';

      const paymentResponseHeader = encodePaymentResponseHeader({
        success: true,
        transaction: `0.0.7162784@1764669900.00000000${String(paidCalls)}`,
        network: 'hedera:testnet',
        payer: '0.0.901111',
      });

      // Wrap JSON in markdown fences on the first call to verify resilient JSON parsing.
      const jsonText = JSON.stringify({
        outcome,
        summary: `Evaluated ${eventData.eventId}`,
        evidenceUrl: eventData.evidenceUrl,
      });
      const content = paidCalls === 1 ? `\`\`\`json\n${jsonText}\n\`\`\`` : jsonText;

      return Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            choices: [{ message: { content } }],
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'payment-response': paymentResponseHeader,
            },
          },
        ),
      );
    },
  });

  const report = await evaluateLabeledEvents(labeledRhizoEvaluationSet, provider);
  assert.equal(report.model, DEFAULT_RHIZO_MODEL);
  assert.equal(report.network, 'rhizo-testnet');
  assert.equal(report.total, labeledRhizoEvaluationSet.length);
  assert.equal(report.accurate, labeledRhizoEvaluationSet.length);
  assert.equal(report.accuracy, 1);
  assert.equal(report.costAsset, 'HBAR');
  assert.equal(
    report.totalCostBaseUnits,
    (BigInt('6953598') * BigInt(labeledRhizoEvaluationSet.length)).toString(),
  );
  assert.equal(report.paymentTxIds?.length, labeledRhizoEvaluationSet.length);
  assert.equal(challengeCalls, labeledRhizoEvaluationSet.length);
  assert.equal(paidCalls, labeledRhizoEvaluationSet.length);
  assert.equal(totalCalls, labeledRhizoEvaluationSet.length * 2);
});

test('Rhizo HTTP provider enforces maxPaymentBaseUnits spend cap and refuses to sign overpriced quotes', async () => {
  const payerKey = PrivateKey.generateECDSA();
  let calls = 0;

  const provider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: '0.0.429274',
    defaultCostBaseUnits: '0',
    x402Payment: {
      hederaAccountId: '0.0.901111',
      hederaPrivateKey: payerKey,
      network: 'hedera:testnet',
      preferredAsset: '0.0.429274',
      maxPaymentBaseUnits: '2000',
    },
    fetchImpl: () => {
      calls += 1;
      return Promise.resolve(
        new globalThis.Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: {
            'content-type': 'application/json',
            'payment-required': buildRhizo402ChallengeHeader(),
          },
        }),
      );
    },
  });

  const sample = labeledRhizoEvaluationSet.at(0);
  assert.ok(sample !== undefined);
  await assert.rejects(
    () => provider.infer(buildRhizoInputEnvelope(sample.event)),
    /exceeds configured maxPaymentBaseUnits 2000/,
  );
  assert.equal(calls, 1);
});

test('Rhizo HTTP provider surfaces clear errors for unconfigured 402, mismatched asset, and redacts private keys', async () => {
  const sample = labeledRhizoEvaluationSet.at(0);
  assert.ok(sample !== undefined);
  const envelope = buildRhizoInputEnvelope(sample.event);

  // 1. Unconfigured x402 payer receives actionable 402 message.
  const noPayerProvider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: 'HBAR',
    defaultCostBaseUnits: '0',
    fetchImpl: () =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: { 'payment-required': buildRhizo402ChallengeHeader() },
        }),
      ),
  });
  await assert.rejects(
    () => noPayerProvider.infer(envelope),
    /RHIZO_HEDERA_ACCOUNT_ID and RHIZO_HEDERA_PRIVATE_KEY/,
  );

  // 2. Mismatched asset never silently falls back to a different asset with different base units.
  const payerKey = PrivateKey.generateECDSA();
  const wrongAssetProvider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: '0.0.999999',
    defaultCostBaseUnits: '0',
    x402Payment: {
      hederaAccountId: '0.0.901111',
      hederaPrivateKey: payerKey,
      network: 'hedera:testnet',
      preferredAsset: '0.0.999999',
    },
    fetchImpl: () =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: { 'payment-required': buildRhizo402ChallengeHeader() },
        }),
      ),
  });
  await assert.rejects(
    () => wrongAssetProvider.infer(envelope),
    /did not offer exact payment for hedera:testnet asset 0\.0\.999999/,
  );

  // 3. Private key string is redacted if echoed in an error.
  const rawHexKey = payerKey.toStringRaw();
  const leakyProvider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: 'HBAR',
    defaultCostBaseUnits: '0',
    x402Payment: {
      hederaAccountId: '0.0.901111',
      hederaPrivateKey: rawHexKey,
      network: 'hedera:testnet',
      preferredAsset: 'HBAR',
    },
    fetchImpl: () =>
      Promise.resolve(
        new globalThis.Response(`upstream error leaking ${rawHexKey}`, { status: 500 }),
      ),
  });
  await assert.rejects(
    () => leakyProvider.infer(envelope),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(rawHexKey), false);
      assert.ok(error.message.includes('[REDACTED]'));
      return true;
    },
  );
});

test('validateResearchRuntimeConfig rejects half-configured Rhizo Hedera payer credentials', () => {
  assert.throws(
    () =>
      validateResearchRuntimeConfig({
        issuerId: 'kantora-research-testnet',
        keyId: 'research-ed25519-v1',
        signingKeyValidFrom: '2026-12-01T00:00:00Z',
        rotatedVerificationKeys: [],
        rhizoEndpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
        rhizoModel: DEFAULT_RHIZO_MODEL,
        rhizoNetwork: 'rhizo-testnet',
        rhizoCostAsset: 'HBAR',
        rhizoDefaultCostBaseUnits: '0',
        rhizoHederaAccountId: '0.0.901111',
        offerPriceBaseUnits: '50000',
        offerPaymentAsset: '0.0.429274',
        offerValiditySeconds: 900,
        offerTtlSeconds: 3600,
        recipientAccountId: '0.0.900003',
        x402FacilitatorUrl: 'https://api.testnet.blocky402.com',
        x402SettlementTimeoutMs: 120_000,
      }),
    /Both RHIZO_HEDERA_ACCOUNT_ID and RHIZO_HEDERA_PRIVATE_KEY must be set together/,
  );
});

test('Rhizo HTTP provider omits response_format when disabled and extracts JSON preceded by model preamble', async () => {
  const sample = labeledRhizoEvaluationSet.at(0);
  assert.ok(sample !== undefined);
  let capturedBody;

  const provider = createRhizoHttpProvider({
    endpointUrl: DEFAULT_RHIZO_ENDPOINT_URL,
    model: DEFAULT_RHIZO_MODEL,
    network: 'rhizo-testnet',
    costAsset: 'HBAR',
    defaultCostBaseUnits: '0',
    useJsonResponseFormat: false,
    fetchImpl: (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `Here is the evaluation:\n{"outcome":"BUY","summary":"Verified announcement","evidenceUrl":"${sample.event.evidence.url}"}`,
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    },
  });

  const result = await provider.infer(buildRhizoInputEnvelope(sample.event));
  assert.equal('response_format' in capturedBody, false);
  assert.deepEqual(result.rawOutput, {
    outcome: 'BUY',
    summary: 'Verified announcement',
    evidenceUrl: sample.event.evidence.url,
  });
});
