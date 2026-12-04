import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RESEARCH_API_VERSION,
  researchHandoffExamples,
} from '../../../packages/contracts/fixtures/research-handoff-examples.mts';
import { parseKantoraEvent } from '../../../packages/contracts/src/events.mts';
import { parseResearchLedgerEntry } from '../../../packages/contracts/src/research-ledger.mts';
import { verifySignedResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import { runPersonBAcceptanceChecks } from '../src/research/acceptance-runner.mts';
import { verifyCustomerAttributionAndLedger } from '../src/research/attribution-verifier.mts';

test('M5 #16 frontend handoff bundle validates all 6 outcomes, labels fixtures, and verifies its signed signal', async () => {
  assert.equal(researchHandoffExamples.apiVersion, RESEARCH_API_VERSION);
  assert.equal(researchHandoffExamples.dataSource, 'fixture');

  for (const event of [
    ...researchHandoffExamples.verifiedEvents,
    ...researchHandoffExamples.unverifiedEvents,
  ]) {
    const parsed = parseKantoraEvent(event);
    assert.equal(parsed.dataSource, 'fixture');
  }

  const requiredStatuses = ['success', 'pending', 'skipped', 'expired', 'failed', 'unavailable'];
  for (const status of requiredStatuses) {
    const example = researchHandoffExamples.outcomes[status];
    assert.equal(example.status, status);
    assert.equal(example.dataSource, 'fixture');
    assert.equal(example.apiVersion, RESEARCH_API_VERSION);
  }

  const successSignal = researchHandoffExamples.outcomes.success.signal;
  assert.ok(successSignal);
  const validCheck = await verifySignedResearchSignal(
    successSignal,
    researchHandoffExamples.verificationKeys,
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(validCheck.valid, true);

  const expiredSignal = researchHandoffExamples.outcomes.expired.signal;
  assert.ok(expiredSignal);
  const expiredCheck = await verifySignedResearchSignal(
    expiredSignal,
    researchHandoffExamples.verificationKeys,
    { now: '2026-12-01T10:05:00Z' },
  );
  assert.equal(expiredCheck.valid, false);
  if (!expiredCheck.valid) {
    assert.equal(expiredCheck.code, 'SIGNAL_EXPIRED');
  }
});

test('M5 #18 Person B release acceptance runner passes all 5 checks with structured evidence', async () => {
  const report = await runPersonBAcceptanceChecks({
    environment: 'test-fixture',
    commit: 'test-sha',
    timestamp: '2026-12-04T21:55:00Z',
  });

  assert.equal(report.allPassed, true);
  assert.equal(report.dataSource, 'fixture');
  assert.equal(report.checks.length, 5);
  for (const check of report.checks) {
    assert.equal(check.passed, true, `Expected acceptance check ${check.check} to pass`);
  }
});

test('M5 #19 customer attribution verifier separates external revenue from team transfers and redacts private entries', () => {
  const teamAccounts = ['0.0.900001', '0.0.900002', '0.0.900003'];

  // Clean ledger with independent external customer passes.
  const cleanReport = verifyCustomerAttributionAndLedger({
    entries: researchHandoffExamples.ledgerExamples,
    teamAccountIds: teamAccounts,
  });
  assert.equal(cleanReport.hasIndependentExternalCustomer, true);
  assert.equal(cleanReport.externalCustomerCount, 1);
  assert.equal(cleanReport.teamTransferCount, 1);
  assert.equal(cleanReport.misclassifiedTeamRevenueIds.length, 0);
  assert.equal(cleanReport.offchainCostsMissingConversion.length, 0);

  // Team account misclassified as external revenue must be flagged and fail external customer check.
  const misclassified = verifyCustomerAttributionAndLedger({
    entries: [
      {
        ...researchHandoffExamples.ledgerExamples[0],
        entryId: 'bad-team-as-customer',
        payer: '0.0.900001',
      },
    ],
    teamAccountIds: teamAccounts,
  });
  assert.equal(misclassified.hasIndependentExternalCustomer, false);
  assert.deepEqual(misclassified.misclassifiedTeamRevenueIds, ['bad-team-as-customer']);

  // Private customer entry (publicationPermission: false) is omitted from publicEntries.
  const withPrivate = verifyCustomerAttributionAndLedger({
    entries: [
      ...researchHandoffExamples.ledgerExamples,
      {
        ...researchHandoffExamples.ledgerExamples[0],
        entryId: 'private-customer-002',
        payer: '0.0.900888',
        publicationPermission: false,
      },
    ],
    teamAccountIds: teamAccounts,
  });
  assert.equal(withPrivate.redactedPrivateEntryCount, 1);
  assert.equal(
    withPrivate.publicEntries.some((entry) => entry.entryId === 'private-customer-002'),
    false,
  );

  // External revenue entry missing txId/explorerUrl is rejected by schema validation.
  assert.throws(
    () =>
      parseResearchLedgerEntry({
        entryId: 'missing-proof',
        dataSource: 'live',
        category: 'external_customer_revenue',
        network: 'hedera-testnet',
        asset: '0.0.900010',
        amountBaseUnits: '50000',
        payer: '0.0.900777',
        payee: '0.0.900003',
        recordedAt: '2026-12-01T10:00:55Z',
        publicationPermission: true,
      }),
    /requires txId and explorerUrl/,
  );
});
