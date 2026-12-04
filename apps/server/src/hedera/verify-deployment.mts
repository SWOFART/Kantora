import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifestFromPath } from '../config.mts';

interface MirrorContractResponse {
  contract_id?: string;
  evm_address?: string;
  deleted?: boolean;
}

interface MirrorTokenResponse {
  token_id?: string;
  symbol?: string;
  decimals?: string;
  deleted?: boolean;
}

interface MirrorAccountResponse {
  account?: string;
  evm_address?: string;
  deleted?: boolean;
  balance?: {
    balance?: number;
    tokens?: Array<{ token_id: string; balance: number }>;
  };
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`Mirror Node request failed (${String(response.status)}): ${url}`);
  }
  return (await response.json()) as T;
}

function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

export async function verifyHederaDeployment(manifestPath: string): Promise<{
  ok: boolean;
  contractsVerified: boolean;
  tokensVerified: boolean;
  accountsProvisioned: boolean;
  checks: Array<{ check: string; status: 'pass' | 'pending' | 'fail'; detail: string }>;
}> {
  const manifest = loadManifestFromPath(manifestPath);
  const base = manifest.mirrorNodeUrl.replace(/\/$/, '');
  const checks: Array<{ check: string; status: 'pass' | 'pending' | 'fail'; detail: string }> = [];

  let contractsVerified = true;
  for (const [label, id, expectedEvm] of [
    ['saucerSwap.router', manifest.saucerSwap.routerId, manifest.saucerSwap.routerAddress],
    ['saucerSwap.quoter', manifest.saucerSwap.quoterId, manifest.saucerSwap.quoterAddress],
  ] as const) {
    const data = await fetchJson<MirrorContractResponse>(`${base}/api/v1/contracts/${id}`);
    const actualEvm = data.evm_address ?? '';
    const ok =
      data.contract_id === id &&
      data.deleted === false &&
      normalizeAddress(actualEvm) === normalizeAddress(expectedEvm);
    if (!ok) {
      contractsVerified = false;
    }
    checks.push({
      check: label,
      status: ok ? 'pass' : 'fail',
      detail: `${id} -> ${actualEvm} (deleted=${String(data.deleted)})`,
    });
  }

  let tokensVerified = true;
  for (const [label, token] of [
    ['tokens.whbar', manifest.tokens.whbar],
    ['tokens.usdc', manifest.tokens.usdc],
  ] as const) {
    const data = await fetchJson<MirrorTokenResponse>(`${base}/api/v1/tokens/${token.tokenId}`);
    const parsedDecimals = Number.parseInt(data.decimals ?? '-1', 10);
    const ok =
      data.token_id === token.tokenId &&
      data.deleted === false &&
      parsedDecimals === token.decimals;
    if (!ok) {
      tokensVerified = false;
    }
    checks.push({
      check: label,
      status: ok ? 'pass' : 'fail',
      detail: `${token.tokenId} (${data.symbol ?? 'unknown'}, decimals=${String(parsedDecimals)})`,
    });
  }

  let accountsOk = true;
  for (const role of ['treasury', 'trader', 'research'] as const) {
    const account = manifest.accounts[role];
    if (account.accountId === null || account.evmAddress === null) {
      checks.push({
        check: `accounts.${role}`,
        status: 'pending',
        detail: 'Not provisioned yet (run pnpm hedera:provision with HEDERA_OPERATOR_ID & HEDERA_OPERATOR_KEY)',
      });
      continue;
    }

    const data = await fetchJson<MirrorAccountResponse>(
      `${base}/api/v1/accounts/${account.accountId}`,
    );
    const tinybars = data.balance?.balance ?? 0;
    const associatedSet = new Set((data.balance?.tokens ?? []).map((t) => t.token_id));
    const missingTokens = account.associatedTokenIds.filter((id) => !associatedSet.has(id));
    const evmMatches =
      data.evm_address !== undefined &&
      normalizeAddress(data.evm_address) === normalizeAddress(account.evmAddress);
    const ok = data.deleted === false && tinybars > 0 && missingTokens.length === 0 && evmMatches;
    if (!ok) {
      accountsOk = false;
    }
    checks.push({
      check: `accounts.${role}`,
      status: ok ? 'pass' : 'fail',
      detail: `${account.accountId} balance=${String(tinybars)} tinybar missingTokens=[${missingTokens.join(',')}]`,
    });
  }

  const ok = contractsVerified && tokensVerified && accountsOk;
  return {
    ok,
    contractsVerified,
    tokensVerified,
    accountsProvisioned: manifest.accountsProvisioned,
    checks,
  };
}

async function main(): Promise<void> {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(currentDir, '..', '..', '..', '..');
  const manifestPath = resolve(
    repoRoot,
    process.env.HEDERA_MANIFEST_PATH?.trim() || 'deployments/hedera-testnet.manifest.json',
  );
  const report = await verifyHederaDeployment(manifestPath);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'hedera_verify_failed', error: message }));
    process.exitCode = 1;
  });
}
