import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const serverRequire = createRequire(resolve(ROOT, 'apps/server/package.json'));
const solc = require('solc');
const { Interface } = serverRequire('ethers');
const SOURCE_PATH = resolve(ROOT, 'contracts/uniswap-v4/KantoraTreasuryGateHook.sol');
const ARTIFACT_PATH = resolve(ROOT, 'contracts/uniswap-v4/KantoraTreasuryGateHook.artifact.json');
const EXPECTED_BEFORE_SWAP_SELECTOR = '0x575e24b4';

const source = readFileSync(SOURCE_PATH, 'utf8');

const input = {
  language: 'Solidity',
  sources: {
    'KantoraTreasuryGateHook.sol': {
      content: source,
    },
  },
  settings: {
    optimizer: {
      enabled: true,
      runs: 200,
    },
    evmVersion: 'cancun',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = Array.isArray(output.errors) ? output.errors : [];
if (errors.length > 0) {
  for (const err of errors) {
    globalThis.console.error(err.formattedMessage ?? err.message ?? JSON.stringify(err));
  }
  throw new Error(`Solidity compilation produced ${String(errors.length)} diagnostic(s)`);
}

const contract = output.contracts?.['KantoraTreasuryGateHook.sol']?.KantoraTreasuryGateHook;
if (!contract) {
  throw new Error('Compiled artifact missing KantoraTreasuryGateHook contract');
}

const bytecode = '0x' + contract.evm.bytecode.object;
const deployedBytecode = '0x' + contract.evm.deployedBytecode.object;
if (bytecode.length <= 2 || deployedBytecode.length <= 2) {
  throw new Error('Compiled bytecode is empty');
}

const iface = new Interface(contract.abi);
const fn = iface.getFunction('beforeSwap');
if (!fn || fn.selector !== EXPECTED_BEFORE_SWAP_SELECTOR) {
  throw new Error(
    `beforeSwap selector mismatch: expected ${EXPECTED_BEFORE_SWAP_SELECTOR}, got ${fn?.selector ?? 'missing'}`,
  );
}

const artifact = {
  contractName: 'KantoraTreasuryGateHook',
  sourcePath: 'contracts/uniswap-v4/KantoraTreasuryGateHook.sol',
  solcVersion: solc.version(),
  evmVersion: 'cancun',
  optimizer: { enabled: true, runs: 200 },
  beforeSwapSelector: fn.selector,
  abi: contract.abi,
  bytecode,
  deployedBytecode,
};

writeFileSync(ARTIFACT_PATH, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
globalThis.console.log(
  JSON.stringify(
    {
      ok: true,
      contractName: artifact.contractName,
      solcVersion: artifact.solcVersion,
      beforeSwapSelector: artifact.beforeSwapSelector,
      bytecodeBytes: (bytecode.length - 2) / 2,
      artifactPath: 'contracts/uniswap-v4/KantoraTreasuryGateHook.artifact.json',
    },
    null,
    2,
  ),
);
