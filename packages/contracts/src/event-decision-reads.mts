import type {
  EventAssetRef,
  EventIntakeProvenance,
  EventValidationOutcome,
} from './events.mts';
import type { SkippedMarketDecision } from './market-decision.mts';
import type { SignedResearchSignal } from './signed-signals.mts';
import type { X402PaymentReceipt } from './research-x402.mts';

export const TRADER_API_VERSION = 'kantora.trader.v1';

export type RecordDataSource = SkippedMarketDecision['dataSource'];

export interface CorrelatedEvidenceRef {
  eventId: string;
  sourceId: string;
  kind: 'official_announcement' | 'wallet_swap' | 'wallet_transfer' | 'unsupported_claim';
  evidenceUrl: string;
  publishedAt: string;
  assetSymbol: string;
  correlationStatus: 'verified_match' | 'ambiguous_attribution';
  attributionSource: string;
  attributionVerificationStatus: string;
  attributionEvidenceUrl?: string;
}

export interface EventRead {
  id: string;
  dataSource: RecordDataSource;
  sourceId: string;
  observedAt: string;
  evidenceUrl: string;
  postUrl?: string;
  eligibleForDecision?: boolean;
  kind?: 'official_announcement' | 'wallet_swap' | 'wallet_transfer' | 'unsupported_claim';
  validationOutcome?: EventValidationOutcome;
  summary?: string;
  publishedAt?: string;
  provenance?: EventIntakeProvenance;
  asset?: EventAssetRef;
  linkedEvidence?: readonly CorrelatedEvidenceRef[];
}

export interface DecisionIdentity {
  id: string;
  eventId: string;
  dataSource: RecordDataSource;
}

export interface PublicDecisionQuote {
  network: string;
  chainId: number;
  poolId: string;
  input: { address: string; decimals: number };
  output: { address: string; decimals: number };
  amountInBaseUnits: string;
  amountOutBaseUnits: string;
  observedAt: string;
  blockNumber?: string;
  poolFeePips?: number;
}

export interface DecisionQuoteSet {
  reference: PublicDecisionQuote;
  saucerSwap: PublicDecisionQuote;
  execution?: PublicDecisionQuote;
}

export interface TreasuryPermitEvidence {
  hookAddress: string;
  treasurySigner: string;
  decisionIdHash: string;
  maxAmountIn: string;
  expiresAt: string;
}

export interface DecisionEvidence {
  source: { eventId: string; url: string };
  executionVenue?: 'saucerswap-v2' | 'uniswap-v4';
  executionNetwork?: string;
  baseline: {
    action: 'SKIP';
    reason: string;
    amountInBaseUnits: string;
    quotes?: DecisionQuoteSet;
  };
  finalQuotes?: DecisionQuoteSet;
  budgetStatus: 'UNASSESSED' | 'CHECKED' | 'RESERVED' | 'REJECTED';
  sourceKind?: EventRead['kind'];
  paidResearch?: boolean;
  costCheckPassed?: boolean;
  publicationPermission: boolean;
  signal?: SignedResearchSignal;
  researchPayment?: X402PaymentReceipt;
  swapReceipt?: {
    transactionId: string;
    settledAt?: string;
    actualInBaseUnits?: string;
    actualOutBaseUnits: string;
    fee: { asset: string; amountBaseUnits: string };
    evidenceUrl: string;
    venue?: 'saucerswap-v2' | 'uniswap-v4';
    network?: string;
    treasuryPermit?: TreasuryPermitEvidence;
  };
  hcs?: { topicId: string; sequence: string; digest: string; transactionId: string };
}

export interface CandidateDecisionRead extends DecisionIdentity {
  status: 'CANDIDATE';
}

export type SettlementSummary = Pick<NonNullable<DecisionEvidence['swapReceipt']>,
  'transactionId' | 'settledAt' | 'venue' | 'network'>;

type PublishedTradeDecision = DecisionIdentity & { ruleVersion: string } & (
  | { status: 'SKIPPED'; action: 'SKIP'; reason: { code: string } }
  | { status: 'CONFIRMED'; action: 'EXECUTE' | 'RESIZE'; settlement?: SettlementSummary }
);

export type DecisionRead =
  | CandidateDecisionRead
  | (DecisionIdentity & { status: 'PENDING' })
  | (DecisionIdentity & { status: 'RESEARCH'; action: 'RESEARCH'; ruleVersion: string; reason: { code: string } })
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
  evidence?: DecisionEvidence;
}

export interface PublicDecisionDetailResponse {
  decision: DecisionRead;
  evidence?: Pick<DecisionEvidence, 'swapReceipt' | 'hcs'> & {
    assessment?: Pick<DecisionEvidence, 'sourceKind' | 'paidResearch' | 'budgetStatus' | 'costCheckPassed'> & {
      initialReason: string;
    };
  };
}
