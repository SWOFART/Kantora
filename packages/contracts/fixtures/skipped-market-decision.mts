import type { SkippedMarketDecision } from '../src/market-decision.mts';

export const skippedMarketDecision = {
  id: 'fixture-market-deployment-unavailable',
  dataSource: 'fixture',
  chainId: 296,
  ruleVersion: 'market-proof-v1',
  baseline: 'SKIP',
  action: 'SKIP',
  reason: {
    code: 'TESTNET_DEPLOYMENT_UNAVAILABLE',
    message: 'The public Hedera testnet deployment manifest for issue #2 is unavailable.',
  },
  settlement: 'NOT_SUBMITTED',
} satisfies SkippedMarketDecision;

export const skippedIncomparableMarketDecision = {
  id: 'fixture-market-incomparable-quotes',
  dataSource: 'fixture',
  chainId: 296,
  ruleVersion: 'market-proof-v1',
  baseline: 'SKIP',
  action: 'SKIP',
  reason: {
    code: 'INCOMPARABLE_QUOTES',
    message: 'The SaucerSwap route trades WHBAR and the Uniswap reference trades WETH. No equivalent wrapped asset was verified.',
  },
  settlement: 'NOT_SUBMITTED',
} satisfies SkippedMarketDecision;
