import type {
  CandidateDecisionRead,
  DecisionDetailResponse,
  DecisionListResponse,
  EventFeedResponse,
  EventRead,
} from '../src/event-decision-reads.mts';

const announcement = {
  id: 'fixture-announcement-001',
  dataSource: 'fixture',
  sourceId: 'fixture-official-news',
  observedAt: '2026-12-01T10:00:00Z',
  evidenceUrl: 'https://example.test/announcements/001',
} satisfies EventRead;

const candidate = {
  id: 'decision:fixture:fixture-announcement-001',
  eventId: announcement.id,
  dataSource: 'fixture',
  status: 'CANDIDATE',
} satisfies CandidateDecisionRead;

export const eventFeed = { events: [announcement] } satisfies EventFeedResponse;
export const decisionList = { decisions: [candidate] } satisfies DecisionListResponse;
export const decisionDetail = { decision: candidate } satisfies DecisionDetailResponse;
