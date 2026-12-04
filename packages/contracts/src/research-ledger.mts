import {
  normalizeChainAddress,
  readDataSource,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readObject,
  readOptionalNonEmptyString,
  readPositiveBaseUnits,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from './canonical-json.mts';

export type LedgerEntryCategory =
  | 'external_customer_revenue'
  | 'team_transfer'
  | 'internal_movement'
  | 'agent_funded_input'
  | 'offchain_inference_cost'
  | 'realized_trading_result';

export interface ConversionSnapshot {
  quoteAsset: string;
  rate: string;
  observedAt: string;
  source: string;
}

export interface ResearchLedgerEntry {
  entryId: string;
  dataSource: RecordDataSource;
  category: LedgerEntryCategory;
  network: string;
  asset: string;
  amountBaseUnits: string;
  payer: string;
  payee: string;
  recordedAt: string;
  txId?: string;
  explorerUrl?: string;
  decisionId?: string;
  signalId?: string;
  publicationPermission: boolean;
  conversion?: ConversionSnapshot;
  note?: string;
}

const DECIMAL_RATE_REGEX = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

const VALID_CATEGORIES = new Set<LedgerEntryCategory>([
  'external_customer_revenue',
  'team_transfer',
  'internal_movement',
  'agent_funded_input',
  'offchain_inference_cost',
  'realized_trading_result',
]);

function parseConversionSnapshot(input: unknown, path: string): ConversionSnapshot {
  const raw = readObject(input, path);
  const rate = readNonEmptyString(raw.rate, `${path}.rate`);
  if (!DECIMAL_RATE_REGEX.test(rate)) {
    throw new TypeError(`${path}.rate must be a non-negative decimal string`);
  }
  return {
    quoteAsset: readNonEmptyString(raw.quoteAsset, `${path}.quoteAsset`),
    rate,
    observedAt: readIsoUtcTimestamp(raw.observedAt, `${path}.observedAt`),
    source: readNonEmptyString(raw.source, `${path}.source`),
  };
}

export function parseResearchLedgerEntry(input: unknown): ResearchLedgerEntry {
  const raw = readObject(input, 'ledgerEntry');
  const category = raw.category;
  if (typeof category !== 'string' || !VALID_CATEGORIES.has(category as LedgerEntryCategory)) {
    throw new TypeError(
      'ledgerEntry.category must be one of external_customer_revenue, team_transfer, internal_movement, agent_funded_input, offchain_inference_cost, or realized_trading_result',
    );
  }
  const typedCategory = category as LedgerEntryCategory;

  if (typeof raw.publicationPermission !== 'boolean') {
    throw new TypeError('ledgerEntry.publicationPermission must be a boolean');
  }

  const txId = readOptionalNonEmptyString(raw.txId, 'ledgerEntry.txId');
  const explorerUrl =
    raw.explorerUrl === undefined
      ? undefined
      : readHttpUrl(raw.explorerUrl, 'ledgerEntry.explorerUrl');

  // On-chain revenue and agent-funded inputs must carry verifiable transaction proof.
  if (
    (typedCategory === 'external_customer_revenue' || typedCategory === 'agent_funded_input') &&
    (txId === undefined || explorerUrl === undefined)
  ) {
    throw new TypeError(
      `ledgerEntry of category "${typedCategory}" requires txId and explorerUrl for independent verification`,
    );
  }

  const conversion =
    raw.conversion === undefined
      ? undefined
      : parseConversionSnapshot(raw.conversion, 'ledgerEntry.conversion');
  const decisionId = readOptionalNonEmptyString(raw.decisionId, 'ledgerEntry.decisionId');
  const signalId = readOptionalNonEmptyString(raw.signalId, 'ledgerEntry.signalId');
  const note = readOptionalNonEmptyString(raw.note, 'ledgerEntry.note');

  const payer =
    typedCategory === 'offchain_inference_cost'
      ? readNonEmptyString(raw.payer, 'ledgerEntry.payer')
      : normalizeChainAddress(readWalletOrTokenAddress(raw.payer, 'ledgerEntry.payer'));
  const payee =
    typedCategory === 'offchain_inference_cost'
      ? readNonEmptyString(raw.payee, 'ledgerEntry.payee')
      : normalizeChainAddress(readWalletOrTokenAddress(raw.payee, 'ledgerEntry.payee'));

  return {
    entryId: readNonEmptyString(raw.entryId, 'ledgerEntry.entryId'),
    dataSource: readDataSource(raw.dataSource, 'ledgerEntry.dataSource'),
    category: typedCategory,
    network: readNetworkId(raw.network, 'ledgerEntry.network'),
    asset: readNonEmptyString(raw.asset, 'ledgerEntry.asset'),
    amountBaseUnits: readPositiveBaseUnits(raw.amountBaseUnits, 'ledgerEntry.amountBaseUnits'),
    payer,
    payee,
    recordedAt: readIsoUtcTimestamp(raw.recordedAt, 'ledgerEntry.recordedAt'),
    ...(txId === undefined ? {} : { txId }),
    ...(explorerUrl === undefined ? {} : { explorerUrl }),
    ...(decisionId === undefined ? {} : { decisionId }),
    ...(signalId === undefined ? {} : { signalId }),
    publicationPermission: raw.publicationPermission,
    ...(conversion === undefined ? {} : { conversion }),
    ...(note === undefined ? {} : { note }),
  };
}
