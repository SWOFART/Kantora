import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decisionDetail,
  decisionList,
  eventFeed,
} from '../../../packages/contracts/fixtures/event-decision-reads.mts';
import { skippedMarketDecision } from '../../../packages/contracts/fixtures/skipped-market-decision.mts';
import { ensureDecisionCandidate } from '../src/trader/decision-candidates.mts';

function fixtureStore() {
  const decisions = new Map();
  return {
    decisions,
    insertOrGetCandidate(candidate) {
      const key = JSON.stringify([candidate.dataSource, candidate.eventId]);
      if (!decisions.has(key)) {
        decisions.set(key, candidate);
      }
      return Promise.resolve(decisions.get(key));
    },
  };
}

const event = eventFeed.events[0];
const eligibleEvent = { ...event, eligibleForDecision: true };

test('fixture reads link an event to the same decision in the list and detail', () => {
  const { decision } = decisionDetail;
  assert.deepEqual(decisionList.decisions, [decision]);
  assert.equal(decision.eventId, event.id);
  assert.equal(event.dataSource, 'fixture');
  assert.equal(decision.dataSource, 'fixture');
});

test('repeating an eligible event concurrently and sequentially preserves one candidate', async () => {
  const store = fixtureStore();
  const [first, concurrentRetry] = await Promise.all([
    ensureDecisionCandidate(eligibleEvent, store),
    ensureDecisionCandidate(eligibleEvent, store),
  ]);
  const laterRetry = await ensureDecisionCandidate(eligibleEvent, store);

  assert.deepEqual(first, decisionDetail.decision);
  assert.equal(concurrentRetry, first);
  assert.equal(laterRetry, first);
  assert.equal(store.decisions.size, 1);
});

test('an ineligible event never reaches the candidate store', async () => {
  const store = {
    insertOrGetCandidate() {
      assert.fail('The store must only receive eligible events');
    },
  };

  assert.equal(await ensureDecisionCandidate({ ...event, eligibleForDecision: false }, store), null);
});

test('a fixture ID cannot consume the live event candidate', async () => {
  const store = fixtureStore();
  const fixture = await ensureDecisionCandidate(eligibleEvent, store);
  const live = await ensureDecisionCandidate({ ...eligibleEvent, dataSource: 'live' }, store);

  assert.equal(store.decisions.size, 2);
  assert.equal(live.dataSource, 'live');
  assert.notEqual(fixture.id, live.id);
});

test('a replay preserves the existing skipped decision and its ID', async () => {
  const store = fixtureStore();
  const existing = { ...skippedMarketDecision, eventId: event.id, status: 'SKIPPED' };
  await store.insertOrGetCandidate(existing);

  assert.equal(await ensureDecisionCandidate(eligibleEvent, store), existing);
  assert.equal(store.decisions.size, 1);
});
