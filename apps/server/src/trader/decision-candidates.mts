import type {
  CandidateDecisionRead,
  DecisionIdentity,
  EventRead,
} from '../../../../packages/contracts/src/event-decision-reads.mts';

export const DECISION_ID_PREFIX = 'decision:';

export interface DecisionCandidateEvent extends Pick<EventRead, 'id' | 'dataSource'> {
  eligibleForDecision: boolean;
}

export interface DecisionCandidateStore {
  // Insert atomically by (dataSource, eventId). Preserve the existing decision and its ID on a conflict.
  insertOrGetCandidate(candidate: CandidateDecisionRead): Promise<DecisionIdentity>;
}

export async function ensureDecisionCandidate(
  event: DecisionCandidateEvent,
  store: DecisionCandidateStore,
): Promise<DecisionIdentity | null> {
  if (!event.eligibleForDecision) {
    return null;
  }

  return store.insertOrGetCandidate({
    id: `${DECISION_ID_PREFIX}${event.dataSource}:${event.id}`,
    eventId: event.id,
    dataSource: event.dataSource,
    status: 'CANDIDATE',
  });
}
