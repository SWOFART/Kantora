import { readFileSync } from 'node:fs';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import {
  readDecimalBaseUnits, readEvmAddress, readHederaEntityId, readNetworkId, readNonEmptyString,
  readNonNegativeInteger, readObject, readPositiveBaseUnits, readPositiveInteger,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { uniswapPoolId, type LiveQuoteConfig } from './live-quotes.mts';
import type { PaidTradeInput } from './paid-research-trader.mts';

const zeroAddress = '0x' + '0'.repeat(40);

function url(value: unknown, path: string): string {
  const parsed = new URL(readNonEmptyString(value, path));
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new TypeError(`${path} requires HTTPS without URL credentials`);
  }
  return parsed.href;
}

function token(value: unknown, path: string, allowNative = false) {
  const raw = readObject(value, path);
  const decimals = readNonNegativeInteger(raw.decimals, `${path}.decimals`);
  if (decimals > 36) throw new RangeError(`${path}.decimals exceeds 36`);
  return {
    address: allowNative && raw.address === zeroAddress ? zeroAddress : readEvmAddress(raw.address, `${path}.address`).toLowerCase(),
    decimals,
  };
}

export function parseTradingRuntimeConfig(input: unknown, manifest: HederaDeploymentManifest, issuerId: string) {
  const config = readObject(input, 'trading config');
  const reference = readObject(config.reference, 'reference');
  const execution = readObject(config.execution, 'execution');
  const rawPool = readObject(reference.pool, 'reference.pool');
  const { trader, research } = manifest.accounts;
  if (!manifest.accountsProvisioned || trader.accountId === null || trader.evmAddress === null
    || research.accountId === null || research.accountId === trader.accountId || manifest.saucerSwap.poolVersion !== 'v2') {
    throw new TypeError('Trading requires distinct provisioned testnet Trader and Research accounts and SaucerSwap v2');
  }
  const pool = {
    currency0: readNonEmptyString(rawPool.currency0, 'pool.currency0'),
    currency1: readNonEmptyString(rawPool.currency1, 'pool.currency1'),
    tickSpacing: readPositiveInteger(rawPool.tickSpacing, 'pool.tickSpacing'),
    fee: readNonNegativeInteger(rawPool.fee, 'pool.fee'),
    hooks: readNonEmptyString(rawPool.hooks, 'pool.hooks'),
    hookData: readNonEmptyString(rawPool.hookData, 'pool.hookData'),
  };
  const inputTokenId = readHederaEntityId(execution.inputTokenId, 'execution.inputTokenId');
  const outputTokenId = readHederaEntityId(execution.outputTokenId, 'execution.outputTokenId');
  const swapInput = token(execution.input, 'execution.input');
  const swapOutput = token(execution.output, 'execution.output');
  const tokenAddress = (id: string) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
  if (!inputTokenId.startsWith('0.0.') || !outputTokenId.startsWith('0.0.') || inputTokenId === outputTokenId
    || swapInput.address !== tokenAddress(inputTokenId) || swapOutput.address !== tokenAddress(outputTokenId)
    || !trader.associatedTokenIds.includes(inputTokenId) || !trader.associatedTokenIds.includes(outputTokenId)) {
    throw new TypeError('The execution tokens must be distinct HTS tokens associated with the Trader');
  }
  const direction = config.direction;
  if (direction !== 'BUY' && direction !== 'SELL') throw new TypeError('Trading direction must be BUY or SELL');
  const feePips = readPositiveInteger(execution.feePips, 'execution.feePips');
  const expectedFeeBaseUnits = readPositiveBaseUnits(execution.feeCapBaseUnits, 'execution.feeCapBaseUnits');
  const quotes: LiveQuoteConfig = {
    market: {
      direction,
      reference: {
        network: readNetworkId(reference.network, 'reference.network'),
        chainId: readPositiveInteger(reference.chainId, 'reference.chainId'),
        poolId: uniswapPoolId(pool), input: token(reference.input, 'reference.input', true),
        output: token(reference.output, 'reference.output', true),
      },
      saucerSwap: {
        network: 'hedera-testnet', chainId: manifest.chainId,
        poolId: readEvmAddress(execution.pool, 'execution.pool').toLowerCase(),
        input: swapInput, output: swapOutput,
      },
    },
    reference: { rpcUrl: url(reference.rpcUrl, 'reference.rpcUrl'), quoter: readEvmAddress(reference.quoter, 'reference.quoter'), pool },
    execution: {
      rpcUrl: manifest.jsonRpcUrl, router: manifest.saucerSwap.routerAddress,
      quoter: manifest.saucerSwap.quoterAddress, feePips, expectedFeeBaseUnits,
    },
  };

  const researchConfig = readObject(config.research, 'research');
  if (researchConfig.publicationPermission !== undefined && typeof researchConfig.publicationPermission !== 'boolean') {
    throw new TypeError('research.publicationPermission must be boolean');
  }
  const price = readPositiveBaseUnits(researchConfig.priceBaseUnits, 'research.priceBaseUnits');
  const paymentFeeBaseUnits = readPositiveBaseUnits(researchConfig.feeCapBaseUnits, 'research.feeCapBaseUnits');
  const rawPaymentAsset = readNonEmptyString(researchConfig.paymentAsset, 'research.paymentAsset');
  const paymentAsset = rawPaymentAsset === 'HBAR' ? rawPaymentAsset : readHederaEntityId(rawPaymentAsset, 'research.paymentAsset');
  if (paymentAsset !== 'HBAR' && (!trader.associatedTokenIds.includes(paymentAsset)
    || !research.associatedTokenIds.includes(paymentAsset))) {
    throw new TypeError('The payment token must be associated with Trader and Research');
  }
  const trade: Omit<PaidTradeInput, 'eventId'> = {
    market: quotes.market,
    research: {
      buyer: trader.accountId, issuerId: readNonEmptyString(issuerId, 'research.issuerId'),
      topic: 'official-announcement',
      remainingBudgetBaseUnits: readDecimalBaseUnits(researchConfig.budgetBaseUnits, 'research.budgetBaseUnits'),
      maxPriceBaseUnits: price, expectedPaymentAsset: paymentAsset,
      expectedNetwork: 'hedera-testnet', expectedRecipient: research.accountId,
      publicationPermission: researchConfig.publicationPermission === true,
    },
    requestedAmountBaseUnits: readPositiveBaseUnits(config.amountBaseUnits, 'amountBaseUnits'),
    minimumBenefitBaseUnits: readDecimalBaseUnits(config.minimumBenefitBaseUnits, 'minimumBenefitBaseUnits'),
    maxQuoteAgeMs: readPositiveInteger(config.maxQuoteAgeMs, 'maxQuoteAgeMs'),
    maxReferenceShortfallBps: readNonNegativeInteger(config.maxReferenceShortfallBps, 'maxReferenceShortfallBps'),
    maxSlippageBps: readNonNegativeInteger(config.maxSlippageBps, 'maxSlippageBps'),
    swapTtlMs: readPositiveInteger(config.swapTtlMs, 'swapTtlMs'),
  };
  if (trade.maxReferenceShortfallBps >= 10_000 || trade.maxSlippageBps >= 10_000) {
    throw new RangeError('Price guards must be below 10,000 basis points');
  }
  const budgets = readObject(config.budgets, 'budgets');
  const limits = new Map(Object.entries(budgets).map(([asset, value]) => {
    const raw = readObject(value, `budgets.${asset}`);
    return [asset, {
      feeReserve: BigInt(readDecimalBaseUnits(raw.reserveBaseUnits, 'fee reserve')),
      perActionLimit: BigInt(readPositiveBaseUnits(raw.actionLimitBaseUnits, 'action limit')),
      dailyLimit: BigInt(readPositiveBaseUnits(raw.dailyLimitBaseUnits, 'daily limit')),
    }] as const;
  }));
  if (![inputTokenId, 'HBAR', paymentAsset].every((asset) => limits.has(asset))) {
    throw new TypeError('Configure funding limits for the swap input, research payment and HBAR fees');
  }
  const reward = config.testnetReward === undefined ? undefined : readObject(config.testnetReward, 'testnetReward');
  const testnetReward = reward && {
    eventId: readNonEmptyString(reward.eventId, 'testnetReward.eventId'),
    commitment: readNonEmptyString(reward.commitment, 'testnetReward.commitment'),
  };
  if (testnetReward && (direction !== 'BUY' || trade.requestedAmountBaseUnits !== '1000'
    || inputTokenId !== '0.0.429274' || outputTokenId !== '0.0.15058' || paymentAsset !== inputTokenId
    || trade.maxSlippageBps !== 200 || BigInt(expectedFeeBaseUnits) > 50_000_000n
    || BigInt(paymentFeeBaseUnits) > 10_000_000n
    || price !== '50000' || trade.research.remainingBudgetBaseUnits !== '50000')) {
    throw new TypeError('Testnet reward mode requires the bounded 0.001 USDC buy and one 0.05 USDC Research offer');
  }
  return {
    quotes, trade, limits, inputTokenId, outputTokenId, paymentAsset,
    liquidityBaseUnits: readPositiveBaseUnits(execution.liquidityCapBaseUnits, 'execution.liquidityCapBaseUnits'),
    paymentFeeBaseUnits,
    gas: readPositiveInteger(execution.gas, 'execution.gas'),
    benefitUrl: testnetReward === undefined ? url(config.benefitUrl, 'benefitUrl') : undefined,
    testnetReward,
    payer: trader.accountId, payerEvmAddress: trader.evmAddress, recipient: research.accountId,
  };
}

export function loadTradingRuntimeConfig(path: string, manifest: HederaDeploymentManifest, issuerId: string) {
  const input: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return parseTradingRuntimeConfig(input, manifest, issuerId);
}
