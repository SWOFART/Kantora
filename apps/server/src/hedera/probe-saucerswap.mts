import { fileURLToPath } from 'node:url';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import {
  readEvmAddress, readObject, readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { loadManifestFromPath } from '../config.mts';

// SaucerSwap V2 uses factory(), getPool(address,address,uint24), and
// quoteExactInputSingle((address,address,uint256,uint24,uint160)).
const selectors = { factory: '0xc45a0155', pool: '0x1698ee82', exactInput: '0xc6a5026a' };
const defaultFeePips = [50, 100, 500, 1500, 3000, 10000] as const;
const zeroAddress = '0x' + '0'.repeat(40);

function hex(value: unknown, path: string, digits?: number): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)
    || (digits !== undefined && value.length !== 2 + digits)) {
    throw new TypeError(`${path} returned invalid hexadecimal data`);
  }
  return value;
}

function abiAddress(data: string): string {
  const raw = hex(data, 'ABI address', 64).slice(2);
  if (!raw.startsWith('0'.repeat(24))) {
    throw new TypeError('ABI address exceeds 160 bits');
  }
  return '0x' + raw.slice(24).toLowerCase();
}

function word(value: string | bigint): string {
  const unpadded = typeof value === 'string' ? readEvmAddress(value, 'ABI token address').slice(2) : value.toString(16);
  if (unpadded.length > 64) {
    throw new RangeError('ABI word exceeds 256 bits');
  }
  return unpadded.padStart(64, '0');
}

function formatAmount(amount: string, decimals: number): string {
  if (decimals === 0) return amount;
  const padded = amount.padStart(decimals + 1, '0');
  return `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
}

interface ProbeOptions {
  amountInBaseUnits: string;
  feePips?: readonly number[];
  block?: string;
  fetchImpl?: typeof fetch;
}

export async function probeSaucerSwap(manifest: HederaDeploymentManifest, options: ProbeOptions) {
  if (manifest.saucerSwap.poolVersion !== 'v2') {
    throw new TypeError('This market probe requires a SaucerSwap v2 deployment');
  }
  const amountInBaseUnits = readPositiveBaseUnits(options.amountInBaseUnits, 'amountInBaseUnits');
  const amountWord = word(BigInt(amountInBaseUnits));
  const fees = [...new Set(options.feePips ?? defaultFeePips)];
  if (fees.length === 0 || fees.some((fee) => !Number.isInteger(fee) || fee <= 0 || fee >= 1_000_000)) {
    throw new RangeError('Supply at least one valid SaucerSwap v2 fee in pips');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  async function rpc(method: 'eth_chainId' | 'eth_blockNumber' | 'eth_call', params: readonly unknown[]) {
    const response = await fetchImpl(manifest.jsonRpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${method} failed with HTTP ${String(response.status)}`);
    const data: unknown = await response.json();
    const result = readObject(data, method);
    if (result.error !== undefined) throw new Error(`${method} returned a JSON-RPC error`);
    return hex(result.result, method);
  }

  const [chain, block] = await Promise.all([
    rpc('eth_chainId', []),
    options.block === undefined ? rpc('eth_blockNumber', []) : hex(options.block, 'block'),
  ]);
  if (BigInt(chain) !== BigInt(manifest.chainId)) {
    throw new Error('RPC chain does not match the Hedera testnet manifest');
  }
  const call = (to: string, data: string) => rpc('eth_call', [{ to, data }, block]);
  const { routerAddress, quoterAddress } = manifest.saucerSwap;
  const [routerFactory, quoterFactory] = await Promise.all([
    call(routerAddress, selectors.factory).then(abiAddress),
    call(quoterAddress, selectors.factory).then(abiAddress),
  ]);
  if (routerFactory === zeroAddress || routerFactory !== quoterFactory) {
    throw new Error('The Router and Quoter do not identify the same SaucerSwap factory');
  }

  const { usdc: input, whbar: output } = manifest.tokens;
  const tokenWords = word(input.evmAddress) + word(output.evmAddress);
  const pools = await Promise.all(fees.map(async (feePips) => {
    const fee = word(BigInt(feePips));
    const poolAddress = abiAddress(await call(routerFactory, selectors.pool + tokenWords + fee));
    if (poolAddress === zeroAddress) return { status: 'NO_POOL', feePips } as const;
    try {
      const data = selectors.exactInput + tokenWords + amountWord + fee + word(0n);
      const result = hex(await call(quoterAddress, data), 'QuoterV2 result', 256);
      const amountOutBaseUnits = String(BigInt(result.slice(0, 66)));
      if (amountOutBaseUnits !== '0') {
        return {
          status: 'QUOTED', poolAddress, feePips, amountOutBaseUnits,
          amountOut: formatAmount(amountOutBaseUnits, output.decimals),
          gasEstimate: String(BigInt('0x' + result.slice(-64))),
        } as const;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Quote unavailable';
      return { status: 'QUOTE_UNAVAILABLE', poolAddress, feePips, message } as const;
    }
    return { status: 'QUOTE_UNAVAILABLE', poolAddress, feePips, message: 'The quote returned zero output' } as const;
  }));
  const marketStatus = pools.some(({ status }) => status === 'QUOTED')
    ? 'QUOTE_AVAILABLE'
    : pools.every(({ status }) => status === 'NO_POOL') ? 'NO_POOL_AT_CHECKED_FEES' : 'QUOTE_UNAVAILABLE';
  return {
    dataSource: 'live',
    chainId: manifest.chainId,
    block,
    factoryAddress: routerFactory,
    routerAddress,
    quoterAddress,
    accountsProvisioned: manifest.accountsProvisioned,
    input,
    output,
    amountInBaseUnits,
    amountIn: formatAmount(amountInBaseUnits, input.decimals),
    marketStatus,
    pools,
  } as const;
}

if (import.meta.main) {
  const manifestPath = fileURLToPath(new URL('../../../../deployments/hedera-testnet.manifest.json', import.meta.url));
  const manifest = loadManifestFromPath(manifestPath);
  const report = await probeSaucerSwap(manifest, {
    amountInBaseUnits: process.argv[2] ?? '1000000',
    block: process.argv[3],
  });
  console.log(JSON.stringify(report, null, 2));
}
