import assert from 'node:assert/strict';
import test from 'node:test';
import rawManifest from '../../../deployments/hedera-testnet.manifest.json' with { type: 'json' };
import { parseHederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { probeSaucerSwap } from '../src/hedera/probe-saucerswap.mts';

const manifest = parseHederaDeploymentManifest(rawManifest);
const abiWord = (value) => value.toString(16).padStart(64, '0');
const factory = abiWord(0x1243een);
const block = '0x29e76a4';
const rpcResult = (result) => globalThis.Response.json({ jsonrpc: '2.0', id: 1, result });

test('probes the public deployment at one block and reports missing pools and executable quote data separately', async () => {
  const seen = [];
  const report = await probeSaucerSwap(manifest, {
    amountInBaseUnits: '1000000',
    block,
    feePips: [500, 3000],
    fetchImpl: async (url, request) => {
      assert.equal(url, manifest.jsonRpcUrl);
      const { method, params } = JSON.parse(request.body);
      if (method === 'eth_chainId') return rpcResult('0x128');
      assert.equal(method, 'eth_call');
      assert.equal(params[1], block);
      const { to, data } = params[0];
      seen.push(to);
      if (data === '0xc45a0155') return rpcResult('0x' + factory);
      if (data.startsWith('0x1698ee82')) {
        return rpcResult('0x' + abiWord(data.endsWith(abiWord(500n)) ? 0x1234n : 0n));
      }
      assert.equal(to, manifest.saucerSwap.quoterAddress);
      assert.equal(data, '0xc6a5026a'
        + manifest.tokens.usdc.evmAddress.slice(2).padStart(64, '0')
        + manifest.tokens.whbar.evmAddress.slice(2).padStart(64, '0')
        + abiWord(1000000n) + abiWord(500n) + abiWord(0n));
      return rpcResult('0x' + [123456789n, 1n, 0n, 84000n].map(abiWord).join(''));
    },
  });
  assert.ok(seen.includes(manifest.saucerSwap.routerAddress));
  assert.equal(report.chainId, 296);
  assert.equal(report.amountIn, '1.000000');
  assert.equal(report.marketStatus, 'QUOTE_AVAILABLE');
  assert.deepEqual(report.pools, [
    {
      status: 'QUOTED',
      feePips: 500,
      poolAddress: '0x0000000000000000000000000000000000001234',
      amountOutBaseUnits: '123456789',
      amountOut: '1.23456789',
      gasEstimate: '84000',
    },
    { status: 'NO_POOL', feePips: 3000 },
  ]);
});

test('a different RPC chain cannot reach any contract calls', async () => {
  await assert.rejects(() => probeSaucerSwap(manifest, {
    amountInBaseUnits: '1000000',
    block,
    fetchImpl: async (_url, request) => {
      assert.equal(JSON.parse(request.body).method, 'eth_chainId');
      return rpcResult('0x127');
    },
  }), /RPC chain does not match/);
});
