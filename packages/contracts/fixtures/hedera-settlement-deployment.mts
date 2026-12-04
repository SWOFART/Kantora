import market from './hedera-market-deployment.json' with { type: 'json' };

export const fixtureHederaSettlementDeployment = {
  ...market,
  accounts: {
    ...market.accounts,
    treasury: {
      accountId: '0.0.900002',
      evmAddress: '0x4444444444444444444444444444444444444444',
      associatedTokenIds: ['0.0.900010'],
    },
    research: {
      accountId: '0.0.900003',
      evmAddress: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      associatedTokenIds: ['0.0.900010'],
    },
  },
};
