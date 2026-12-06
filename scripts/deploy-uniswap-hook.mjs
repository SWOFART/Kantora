import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { argv, env } from 'node:process';
import {
  DETERMINISTIC_CREATE2_DEPLOYER,
  BEFORE_SWAP_FLAG,
  ALL_HOOK_MASK,
  encodeBeforeSwapHookInitCode,
  hashDecisionId,
  mineBeforeSwapHookSalt,
  signTreasurySwapPermit,
} from '../apps/server/src/evm/treasury-permit.mts';
import {
  UNISWAP_V4_DEPLOYMENTS,
  encodeUniswapV4ExactInputSingleCalldata,
} from '../apps/server/src/evm/uniswap-v4-gateway.mts';
import { uniswapPoolId } from '../apps/server/src/trader/live-quotes.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverRequire = createRequire(resolve(ROOT, 'apps/server/package.json'));
const { AbiCoder, Contract, Interface, JsonRpcProvider, Wallet, ZeroAddress } = serverRequire('ethers');

const ARTIFACT_PATH = resolve(ROOT, 'contracts/uniswap-v4/KantoraTreasuryGateHook.artifact.json');
const OUTPUT_PATH = resolve(ROOT, 'deployments/uniswap-v4-sepolia.json');
const DEFAULT_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
const DEFAULT_TREASURY_SIGNER = '0x3a82dE5581725A9C5EB532D19Bd71f9A42502085';
const SEPOLIA_USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const POOL_FEE = 3000;
const TICK_SPACING = 60;

const coder = AbiCoder.defaultAbiCoder();
const poolKeyType = 'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';

function readArgValue(flag) {
  const index = argv.indexOf(flag);
  if (index >= 0 && index + 1 < argv.length) {
    return argv[index + 1];
  }
  return undefined;
}

const dryRun = argv.includes('--dry-run');
const rpcUrl = readArgValue('--rpc') ?? env.SEPOLIA_RPC_URL?.trim() ?? DEFAULT_RPC_URL;
const deployment = UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'];
if (!deployment || !deployment.positionManager) {
  throw new Error('Sepolia Uniswap v4 deployment constants missing');
}

const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, 'utf8'));
const privateKey = env.SEPOLIA_TRADER_PRIVATE_KEY?.trim() || env.EVM_TRADER_PRIVATE_KEY?.trim();
const treasurySignerKey = env.EVM_TREASURY_SIGNER_PRIVATE_KEY?.trim() || privateKey;

const treasurySignerAddress = readArgValue('--treasury-signer')
  ?? (treasurySignerKey ? new Wallet(treasurySignerKey).address : DEFAULT_TREASURY_SIGNER);

const constructorArgs = {
  poolManager: deployment.poolManager,
  treasurySigner: treasurySignerAddress,
  quoter: deployment.quoter,
};

const { initCode, initCodeHash } = encodeBeforeSwapHookInitCode(artifact.bytecode, constructorArgs);
const mined = mineBeforeSwapHookSalt(DETERMINISTIC_CREATE2_DEPLOYER, initCodeHash);

if ((BigInt(mined.hookAddress) & ALL_HOOK_MASK) !== BEFORE_SWAP_FLAG) {
  throw new Error(`Mined hook address ${mined.hookAddress} does not satisfy BEFORE_SWAP_FLAG (0x0080)`);
}

const hookedPool = {
  currency0: ZeroAddress,
  currency1: SEPOLIA_USDC,
  fee: POOL_FEE,
  tickSpacing: TICK_SPACING,
  hooks: mined.hookAddress.toLowerCase(),
  hookData: '0x',
};
const hookedPoolId = uniswapPoolId(hookedPool);

if (dryRun) {
  globalThis.console.log(JSON.stringify({
    ok: true,
    mode: 'dry-run',
    network: deployment.network,
    chainId: deployment.chainId,
    deployer: DETERMINISTIC_CREATE2_DEPLOYER,
    constructorArgs,
    initCodeHash,
    salt: mined.salt,
    iterations: mined.iterations,
    hookAddress: mined.hookAddress,
    low14BitsHex: '0x' + (BigInt(mined.hookAddress) & ALL_HOOK_MASK).toString(16).padStart(4, '0'),
    hookedPool,
    hookedPoolId,
  }, null, 2));
} else {
  if (!privateKey || !treasurySignerKey) {
    throw new Error('Set SEPOLIA_TRADER_PRIVATE_KEY (or pass --dry-run) to execute live Sepolia deployment');
  }

  const provider = new JsonRpcProvider(rpcUrl);
  const wallet = new Wallet(privateKey, provider);
  const treasuryWallet = new Wallet(treasurySignerKey);
  const walletAddr = await wallet.getAddress();
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== deployment.chainId) {
    throw new Error(`RPC chainId mismatch: expected ${String(deployment.chainId)}, got ${String(net.chainId)}`);
  }

  // 1. Deploy KantoraTreasuryGateHook via deterministic CREATE2 deployer
  let deployTxHash = null;
  const existingCode = await provider.getCode(mined.hookAddress);
  if (existingCode === '0x') {
    const deployData = '0x' + mined.salt.slice(2) + initCode.slice(2);
    const tx = await wallet.sendTransaction({
      to: DETERMINISTIC_CREATE2_DEPLOYER,
      data: deployData,
      gasLimit: 1_500_000n,
    });
    const receipt = await tx.wait();
    deployTxHash = receipt.hash;
    const postCode = await provider.getCode(mined.hookAddress);
    if (postCode === '0x') {
      throw new Error('CREATE2 deployment succeeded without runtime code at predicted hookAddress');
    }
  }

  const stateView = new Contract(deployment.stateView, [
    'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)',
    'function getLiquidity(bytes32 poolId) view returns (uint128)',
  ], provider);
  const usdcContract = new Contract(SEPOLIA_USDC, [
    'function balanceOf(address owner) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 value) returns (bool)',
  ], wallet);
  const permit2Contract = new Contract(deployment.permit2, [
    'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
    'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  ], wallet);
  const poolManagerContract = new Contract(deployment.poolManager, [
    `function initialize(${poolKeyType} key, uint160 sqrtPriceX96) returns (int24 tick)`,
  ], wallet);
  const posmContract = new Contract(deployment.positionManager, [
    'function modifyLiquidities(bytes unlockData, uint256 deadline) payable',
  ], wallet);

  // 2. Reference ETH/USDC price from unhooked Sepolia pool
  const unhookedPool = {
    currency0: ZeroAddress,
    currency1: SEPOLIA_USDC,
    fee: POOL_FEE,
    tickSpacing: TICK_SPACING,
    hooks: ZeroAddress,
    hookData: '0x',
  };
  const unhookedPoolId = uniswapPoolId(unhookedPool);
  const [refSqrtPriceX96] = await stateView.getSlot0(unhookedPoolId);
  if (BigInt(refSqrtPriceX96) === 0n) {
    throw new Error('Unhooked Sepolia ETH/USDC pool is not initialized');
  }

  // 3. Ensure at least 5 USDC by swapping 0.0005 ETH on unhooked ETH/USDC pool if needed
  let fundingSwapTxHash = null;
  const usdcBalance = await usdcContract.balanceOf(walletAddr);
  if (usdcBalance < 5_000_000n) {
    const seedEthIn = 500_000_000_000_000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const seedData = encodeUniswapV4ExactInputSingleCalldata({
      pool: unhookedPool,
      zeroForOne: true,
      amountIn: seedEthIn,
      amountOutMinimum: 1_000_000n,
      hookData: '0x',
      deadline,
    });
    const seedTx = await wallet.sendTransaction({
      to: deployment.universalRouter,
      data: seedData,
      value: seedEthIn,
      gasLimit: 350_000n,
    });
    const seedReceipt = await seedTx.wait();
    fundingSwapTxHash = seedReceipt.hash;
  }

  // 4. Initialize hooked ETH/USDC pool if not yet initialized
  let initPoolTxHash = null;
  const [hookedSqrtPrice] = await stateView.getSlot0(hookedPoolId);
  if (BigInt(hookedSqrtPrice) === 0n) {
    const initTx = await poolManagerContract.initialize(
      [ZeroAddress, SEPOLIA_USDC, POOL_FEE, TICK_SPACING, mined.hookAddress],
      BigInt(refSqrtPriceX96),
      { gasLimit: 300_000n },
    );
    const initReceipt = await initTx.wait();
    initPoolTxHash = initReceipt.hash;
  }

  // 5. Seed micro full-range liquidity if needed
  let addLiquidityTxHash = null;
  const currentLiq = await stateView.getLiquidity(hookedPoolId);
  if (BigInt(currentLiq) === 0n) {
    const neededUsdc = 10_000_000n;
    const neededEth = 500_000_000_000_000n;
    const erc20Allowance = await usdcContract.allowance(walletAddr, deployment.permit2);
    if (erc20Allowance < neededUsdc) {
      await (await usdcContract.approve(deployment.permit2, (1n << 256n) - 1n)).wait();
    }
    const [p2Amt, p2Exp] = await permit2Contract.allowance(walletAddr, SEPOLIA_USDC, deployment.positionManager);
    const nowSec = Math.floor(Date.now() / 1000);
    if (BigInt(p2Amt) < neededUsdc || Number(p2Exp) <= nowSec + 300) {
      const expFuture = BigInt(nowSec + 365 * 86_400);
      await (await permit2Contract.approve(SEPOLIA_USDC, deployment.positionManager, (1n << 160n) - 1n, expFuture)).wait();
    }

    const mintActions = '0x020d14'; // MINT_POSITION + SETTLE_PAIR + SWEEP
    const mintParams = [
      coder.encode(
        [poolKeyType, 'int24', 'int24', 'uint256', 'uint128', 'uint128', 'address', 'bytes'],
        [
          [ZeroAddress, SEPOLIA_USDC, POOL_FEE, TICK_SPACING, mined.hookAddress],
          -887220,
          887220,
          10_000_000_000n,
          neededEth,
          neededUsdc,
          walletAddr,
          '0x',
        ],
      ),
      coder.encode(['address', 'address'], [ZeroAddress, SEPOLIA_USDC]),
      coder.encode(['address', 'address'], [ZeroAddress, walletAddr]),
    ];
    const unlockData = coder.encode(['bytes', 'bytes[]'], [mintActions, mintParams]);
    const mintTx = await posmContract.modifyLiquidities(
      unlockData,
      BigInt(nowSec + 600),
      { value: neededEth, gasLimit: 600_000n },
    );
    const mintReceipt = await mintTx.wait();
    addLiquidityTxHash = mintReceipt.hash;
  }

  // 6. Negative proof: swap without Treasury hookData must revert
  const demoSwapEthIn = 50_000_000_000_000n; // 0.00005 ETH
  const swapDeadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const unpermittedCalldata = encodeUniswapV4ExactInputSingleCalldata({
    pool: hookedPool,
    zeroForOne: true,
    amountIn: demoSwapEthIn,
    amountOutMinimum: 1n,
    hookData: '0x',
    deadline: swapDeadline,
  });
  let unauthorizedRevertData = null;
  let unauthorizedReverted = false;
  try {
    await provider.call({
      from: walletAddr,
      to: deployment.universalRouter,
      value: demoSwapEthIn,
      data: unpermittedCalldata,
    });
  } catch (err) {
    unauthorizedReverted = true;
    unauthorizedRevertData = err && typeof err === 'object' && 'data' in err ? String(err.data) : String(err);
  }
  if (!unauthorizedReverted) {
    throw new Error('Expected unpermitted swap against hooked pool to revert, but eth_call succeeded');
  }

  // 7. Positive proof: live swap authorized by Treasury EIP-191 signature
  const demoDecisionId = `decision:live:sepolia-hook-proof:${String(Math.floor(Date.now() / 1000))}`;
  const permit = await signTreasurySwapPermit(treasurySignerKey, {
    chainId: deployment.chainId,
    hookAddress: mined.hookAddress,
    poolId: hookedPoolId,
    decisionIdHash: hashDecisionId(demoDecisionId),
    zeroForOne: true,
    maxAmountIn: demoSwapEthIn,
    expiry: swapDeadline,
  });
  const permittedCalldata = encodeUniswapV4ExactInputSingleCalldata({
    pool: hookedPool,
    zeroForOne: true,
    amountIn: demoSwapEthIn,
    amountOutMinimum: 1n,
    hookData: permit.hookData,
    deadline: swapDeadline,
  });
  const swapTx = await wallet.sendTransaction({
    to: deployment.universalRouter,
    data: permittedCalldata,
    value: demoSwapEthIn,
    gasLimit: 350_000n,
  });
  const swapReceipt = await swapTx.wait();
  const hookIface = new Interface(artifact.abi);
  const authEvents = swapReceipt.logs
    .filter((l) => l.address.toLowerCase() === mined.hookAddress.toLowerCase())
    .map((l) => hookIface.parseLog(l))
    .filter((parsed) => parsed !== null && parsed.name === 'TreasurySwapAuthorized');

  if (authEvents.length === 0) {
    throw new Error('Authorized swap succeeded without TreasurySwapAuthorized log from KantoraTreasuryGateHook');
  }

  const record = {
    schemaVersion: 'kantora.uniswap-v4.deployment.v1',
    network: deployment.network,
    chainId: deployment.chainId,
    updatedAt: new Date().toISOString(),
    deployerAddress: walletAddr,
    treasurySigner: treasuryWallet.address,
    contracts: {
      poolManager: deployment.poolManager,
      universalRouter: deployment.universalRouter,
      permit2: deployment.permit2,
      positionManager: deployment.positionManager,
      stateView: deployment.stateView,
      quoter: deployment.quoter,
      create2Deployer: DETERMINISTIC_CREATE2_DEPLOYER,
      hookAddress: mined.hookAddress,
    },
    create2: {
      salt: mined.salt,
      initCodeHash,
      beforeSwapSelector: artifact.beforeSwapSelector,
    },
    unhookedReferencePoolId: unhookedPoolId,
    hookedPool,
    hookedPoolId,
    transactions: {
      hookDeployTxHash: deployTxHash,
      fundingSwapTxHash,
      poolInitializeTxHash: initPoolTxHash,
      liquidityMintTxHash: addLiquidityTxHash,
      authorizedSwapTxHash: swapReceipt.hash,
      authorizedSwapEvidenceUrl: `${deployment.explorerTxBaseUrl}/${swapReceipt.hash}`,
    },
    verification: {
      unauthorizedSwapBlocked: unauthorizedReverted,
      unauthorizedRevertData,
      authorizedSwapBlockNumber: swapReceipt.blockNumber,
      authorizedSwapDecisionId: demoDecisionId,
      authorizedSwapDecisionIdHash: permit.decisionIdHash,
      authorizedEventCount: authEvents.length,
    },
  };

  writeFileSync(OUTPUT_PATH, JSON.stringify(record, null, 2) + '\n', 'utf8');
  globalThis.console.log(JSON.stringify(record, null, 2));
}
