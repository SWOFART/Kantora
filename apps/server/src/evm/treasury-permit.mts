import {
  AbiCoder,
  SigningKey,
  Wallet,
  getAddress,
  getCreate2Address,
  getBytes,
  keccak256,
  toUtf8Bytes,
  verifyMessage,
} from 'ethers';

export const BEFORE_SWAP_FLAG = 0x0080n;
export const ALL_HOOK_MASK = 0x3fffn;
export const DETERMINISTIC_CREATE2_DEPLOYER = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

const coder = AbiCoder.defaultAbiCoder();
const BYTES32_REGEX = /^0x[\da-fA-F]{64}$/;
const EVM_ADDRESS_REGEX = /^0x[\da-fA-F]{40}$/;

export interface TreasuryPermitInput {
  chainId: number;
  hookAddress: string;
  poolId: string;
  decisionIdHash: string;
  zeroForOne: boolean;
  maxAmountIn: bigint;
  expiry: bigint;
}

export interface SignedTreasuryPermit {
  hookData: string;
  digest: string;
  signature: string;
  treasurySigner: string;
  decisionIdHash: string;
  poolId: string;
  zeroForOne: boolean;
  maxAmountIn: string;
  expiresAt: string;
}

export interface DecodedTreasuryPermit {
  decisionIdHash: string;
  zeroForOne: boolean;
  maxAmountIn: bigint;
  expiry: bigint;
  signature: string;
}

function assertBytes32(value: string, label: string): string {
  if (!BYTES32_REGEX.test(value)) {
    throw new TypeError(`${label} must be a 32-byte 0x hex string`);
  }
  return value.toLowerCase();
}

function assertAddress(value: string, label: string): string {
  if (!EVM_ADDRESS_REGEX.test(value)) {
    throw new TypeError(`${label} must be a valid EVM address`);
  }
  return getAddress(value);
}

export function hashDecisionId(decisionId: string): string {
  if (decisionId.trim().length === 0) {
    throw new TypeError('decisionId must be a non-empty string');
  }
  return keccak256(toUtf8Bytes(decisionId));
}

export function computeTreasuryPermitDigest(params: TreasuryPermitInput): string {
  if (!Number.isInteger(params.chainId) || params.chainId <= 0) {
    throw new RangeError('chainId must be a positive integer');
  }
  if (params.maxAmountIn <= 0n || params.expiry <= 0n) {
    throw new RangeError('maxAmountIn and expiry must be positive');
  }
  const hookAddress = assertAddress(params.hookAddress, 'hookAddress');
  const poolId = assertBytes32(params.poolId, 'poolId');
  const decisionIdHash = assertBytes32(params.decisionIdHash, 'decisionIdHash');

  return keccak256(
    coder.encode(
      ['uint256', 'address', 'bytes32', 'bytes32', 'bool', 'uint256', 'uint256'],
      [
        BigInt(params.chainId),
        hookAddress,
        poolId,
        decisionIdHash,
        params.zeroForOne,
        params.maxAmountIn,
        params.expiry,
      ],
    ),
  );
}

export async function signTreasurySwapPermit(
  privateKey: string,
  params: TreasuryPermitInput,
): Promise<SignedTreasuryPermit> {
  const signer = new Wallet(privateKey);
  const digest = computeTreasuryPermitDigest(params);
  const signature = await signer.signMessage(getBytes(digest));
  const decisionIdHash = assertBytes32(params.decisionIdHash, 'decisionIdHash');
  const poolId = assertBytes32(params.poolId, 'poolId');

  const hookData = coder.encode(
    ['bytes32', 'bool', 'uint256', 'uint256', 'bytes'],
    [decisionIdHash, params.zeroForOne, params.maxAmountIn, params.expiry, signature],
  );

  return {
    hookData,
    digest,
    signature,
    treasurySigner: signer.address,
    decisionIdHash,
    poolId,
    zeroForOne: params.zeroForOne,
    maxAmountIn: String(params.maxAmountIn),
    expiresAt: new Date(Number(params.expiry) * 1000).toISOString(),
  };
}

export function decodeTreasuryHookData(hookData: string): DecodedTreasuryPermit {
  const [decisionIdHash, zeroForOne, maxAmountIn, expiry, signature] = coder.decode(
    ['bytes32', 'bool', 'uint256', 'uint256', 'bytes'],
    hookData,
  ) as [string, boolean, bigint, bigint, string];

  return {
    decisionIdHash: decisionIdHash.toLowerCase(),
    zeroForOne,
    maxAmountIn,
    expiry,
    signature,
  };
}

export function verifyTreasurySwapPermit(
  hookData: string,
  expected: {
    chainId: number;
    hookAddress: string;
    poolId: string;
    decisionIdHash?: string;
    zeroForOne: boolean;
    amountIn: bigint;
    treasurySigner: string;
    nowSeconds: bigint;
  },
): { valid: true; permit: DecodedTreasuryPermit; digest: string; recoveredSigner: string } | { valid: false; reason: string } {
  let permit: DecodedTreasuryPermit;
  try {
    permit = decodeTreasuryHookData(hookData);
  } catch {
    return { valid: false, reason: 'MALFORMED_HOOK_DATA' };
  }

  if (expected.decisionIdHash !== undefined && permit.decisionIdHash !== expected.decisionIdHash.toLowerCase()) {
    return { valid: false, reason: 'DECISION_ID_MISMATCH' };
  }
  if (permit.expiry < expected.nowSeconds) {
    return { valid: false, reason: 'PERMIT_EXPIRED' };
  }
  if (permit.zeroForOne !== expected.zeroForOne) {
    return { valid: false, reason: 'DIRECTION_MISMATCH' };
  }
  if (expected.amountIn <= 0n || expected.amountIn > permit.maxAmountIn) {
    return { valid: false, reason: 'AMOUNT_EXCEEDS_TREASURY_LIMIT' };
  }

  let digest: string;
  try {
    digest = computeTreasuryPermitDigest({
      chainId: expected.chainId,
      hookAddress: expected.hookAddress,
      poolId: expected.poolId,
      decisionIdHash: permit.decisionIdHash,
      zeroForOne: permit.zeroForOne,
      maxAmountIn: permit.maxAmountIn,
      expiry: permit.expiry,
    });
  } catch {
    return { valid: false, reason: 'INVALID_PERMIT_PARAMS' };
  }

  let recoveredSigner: string;
  try {
    recoveredSigner = verifyMessage(getBytes(digest), permit.signature);
  } catch {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  if (recoveredSigner.toLowerCase() !== expected.treasurySigner.toLowerCase()) {
    return { valid: false, reason: 'INVALID_TREASURY_SIGNER' };
  }

  return { valid: true, permit, digest, recoveredSigner };
}

export function encodeBeforeSwapHookInitCode(
  bytecode: string,
  constructorArgs: { poolManager: string; treasurySigner: string; quoter: string },
): { initCode: string; initCodeHash: string } {
  if (!/^0x(?:[\da-fA-F]{2})+$/.test(bytecode)) {
    throw new TypeError('Hook bytecode must be a non-empty hex byte string');
  }
  const encodedArgs = coder.encode(
    ['address', 'address', 'address'],
    [
      assertAddress(constructorArgs.poolManager, 'poolManager'),
      assertAddress(constructorArgs.treasurySigner, 'treasurySigner'),
      assertAddress(constructorArgs.quoter, 'quoter'),
    ],
  );
  const initCode = bytecode + encodedArgs.slice(2);
  return {
    initCode,
    initCodeHash: keccak256(initCode),
  };
}

export function mineBeforeSwapHookSalt(
  deployer: string,
  initCodeHash: string,
  maxIterations = 2_000_000,
): { salt: string; hookAddress: string; iterations: number } {
  const normalizedDeployer = assertAddress(deployer, 'deployer');
  const normalizedHash = assertBytes32(initCodeHash, 'initCodeHash');
  if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
    throw new RangeError('maxIterations must be a positive integer');
  }

  for (let i = 0; i < maxIterations; i += 1) {
    const salt = '0x' + i.toString(16).padStart(64, '0');
    const hookAddress = getCreate2Address(normalizedDeployer, salt, normalizedHash);
    if ((BigInt(hookAddress) & ALL_HOOK_MASK) === BEFORE_SWAP_FLAG) {
      return { salt, hookAddress, iterations: i + 1 };
    }
  }

  throw new Error(`Could not mine BEFORE_SWAP hook salt within ${String(maxIterations)} iterations`);
}

export function addressFromPrivateKey(privateKey: string): string {
  return SigningKey.computePublicKey(privateKey, false).length > 0
    ? new Wallet(privateKey).address
    : '';
}
