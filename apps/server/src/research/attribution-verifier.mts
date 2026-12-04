import {
  normalizeChainAddress,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseResearchLedgerEntry,
  type ResearchLedgerEntry,
} from '../../../../packages/contracts/src/research-ledger.mts';

export interface CustomerAttributionReport {
  hasIndependentExternalCustomer: boolean;
  externalCustomerCount: number;
  teamTransferCount: number;
  misclassifiedTeamRevenueIds: readonly string[];
  publicEntries: readonly ResearchLedgerEntry[];
  redactedPrivateEntryCount: number;
  totalsByCategoryAndAsset: Record<string, Record<string, string>>;
  offchainCostsMissingConversion: readonly string[];
}

function addAssetTotal(
  totals: Record<string, Record<string, bigint>>,
  category: string,
  asset: string,
  amount: bigint,
): void {
  const bucket = totals[category] ?? {};
  bucket[asset] = (bucket[asset] ?? 0n) + amount;
  totals[category] = bucket;
}

export function verifyCustomerAttributionAndLedger(options: {
  entries: readonly ResearchLedgerEntry[];
  teamAccountIds: readonly string[];
}): CustomerAttributionReport {
  const teamAccounts = new Set(
    options.teamAccountIds.map((id, index) =>
      normalizeChainAddress(readWalletOrTokenAddress(id, `teamAccountIds[${String(index)}]`)),
    ),
  );

  const externalCustomers = new Set<string>();
  const misclassifiedTeamRevenueIds: string[] = [];
  const offchainCostsMissingConversion: string[] = [];
  const publicEntries: ResearchLedgerEntry[] = [];
  let teamTransferCount = 0;
  let redactedPrivateEntryCount = 0;
  const rawTotals: Record<string, Record<string, bigint>> = {};

  for (const rawEntry of options.entries) {
    const entry = parseResearchLedgerEntry(rawEntry);
    const amount = BigInt(entry.amountBaseUnits);

    if (entry.category === 'team_transfer') {
      teamTransferCount += 1;
    }

    if (entry.category === 'external_customer_revenue') {
      if (teamAccounts.has(entry.payer)) {
        // Team-owned accounts must never be counted as external customer revenue.
        misclassifiedTeamRevenueIds.push(entry.entryId);
      } else {
        externalCustomers.add(entry.payer);
      }
    }

    if (entry.category === 'offchain_inference_cost' && entry.conversion === undefined) {
      offchainCostsMissingConversion.push(entry.entryId);
    }

    addAssetTotal(rawTotals, entry.category, entry.asset, amount);

    if (entry.publicationPermission) {
      publicEntries.push(entry);
    } else {
      redactedPrivateEntryCount += 1;
    }
  }

  const totalsByCategoryAndAsset: Record<string, Record<string, string>> = {};
  for (const [category, assetMap] of Object.entries(rawTotals)) {
    const formatted: Record<string, string> = {};
    for (const [asset, sum] of Object.entries(assetMap)) {
      formatted[asset] = sum.toString();
    }
    totalsByCategoryAndAsset[category] = formatted;
  }

  return {
    hasIndependentExternalCustomer:
      externalCustomers.size > 0 && misclassifiedTeamRevenueIds.length === 0,
    externalCustomerCount: externalCustomers.size,
    teamTransferCount,
    misclassifiedTeamRevenueIds,
    publicEntries,
    redactedPrivateEntryCount,
    totalsByCategoryAndAsset,
    offchainCostsMissingConversion,
  };
}
