import type { HEDERA_TESTNET_CHAIN_ID } from './hedera-market-deployment.mts';

export interface SkippedMarketDecision {
  id: string;
  dataSource: 'fixture' | 'live';
  chainId: typeof HEDERA_TESTNET_CHAIN_ID;
  ruleVersion: string;
  baseline: 'SKIP';
  action: 'SKIP';
  reason: {
    code: 'TESTNET_DEPLOYMENT_UNAVAILABLE' | 'INCOMPARABLE_QUOTES';
    message: string;
  };
  settlement: 'NOT_SUBMITTED';
}
