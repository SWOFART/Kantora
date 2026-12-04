import type { SkippedMarketDecision } from './market-decision.mts';

export type RecordDataSource = SkippedMarketDecision['dataSource'];

export interface EventRead {
  id: string;
  dataSource: RecordDataSource;
  sourceId: string;
  observedAt: string;
  evidenceUrl: string;
}

export interface DecisionIdentity {
  id: string;
  eventId: string;
  dataSource: RecordDataSource;
}

export interface CandidateDecisionRead extends DecisionIdentity {
  status: 'CANDIDATE';
}

type PublishedTradeDecision = DecisionIdentity & { ruleVersion: string } & (
  | { status: 'SKIPPED'; action: 'SKIP'; reason: { code: string } }
  | { status: 'CONFIRMED'; action: 'EXECUTE' | 'RESIZE' }
);

export type DecisionRead =
  | CandidateDecisionRead
  | (DecisionIdentity & { status: 'PENDING' })
  | PublishedTradeDecision
  | (DecisionIdentity & SkippedMarketDecision & { status: 'SKIPPED' });

export interface EventFeedResponse {
  events: readonly EventRead[];
}

export interface DecisionListResponse {
  decisions: readonly DecisionRead[];
}

export interface DecisionDetailResponse {
  decision: DecisionRead;
}
