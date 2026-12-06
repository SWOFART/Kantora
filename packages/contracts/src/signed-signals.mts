import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalizeJson,
  readDataSource,
  readDecimalBaseUnits,
  readHttpUrl,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readNonNegativeInteger,
  readObject,
  readOptionalNonEmptyString,
  sha256Hex,
  type RecordDataSource,
} from './canonical-json.mts';
import { parseEventAssetRef, type EventAssetRef } from './events.mts';

export const SIGNAL_SERIALIZATION_VERSION = 'kantora.signal.v1';
export const SIGNAL_SERIALIZATION_VERSION_V2 = 'kantora.signal.v2';
export type SignalSerializationVersion =
  | typeof SIGNAL_SERIALIZATION_VERSION
  | typeof SIGNAL_SERIALIZATION_VERSION_V2;

export type SignalDirectionOutcome = 'BUY' | 'SELL' | 'HOLD' | 'INSUFFICIENT_EVIDENCE';

export interface SignalIssuer {
  id: string;
  keyId: string;
  algorithm: 'Ed25519';
}

export interface SignalEvidenceRef {
  url: string;
  eventId?: string;
  kind?: 'primary_source' | 'post' | 'onchain_swap';
  network?: string;
  txId?: string;
  logIndex?: number;
}

export interface SignalInferenceRecord {
  model: string;
  network: string;
  latencyMs: number;
  cost: {
    asset: string;
    amountBaseUnits: string;
  };
}

export interface UnsignedResearchSignal {
  serializationVersion: SignalSerializationVersion;
  signalId: string;
  eventId: string;
  dataSource: RecordDataSource;
  issuer: SignalIssuer;
  topic: string;
  asset: EventAssetRef;
  outcome: SignalDirectionOutcome;
  summary: string;
  evidence: SignalEvidenceRef;
  linkedEvidence?: readonly SignalEvidenceRef[];
  observedAt: string;
  issuedAt: string;
  expiresAt: string;
  inference: SignalInferenceRecord;
}

export interface SignedResearchSignal {
  payload: UnsignedResearchSignal;
  signature: string;
}

export type VerificationKeyStatus = 'active' | 'rotated' | 'revoked';

export interface SignalVerificationKey {
  issuerId: string;
  keyId: string;
  algorithm: 'Ed25519';
  publicKeySpkiBase64: string;
  status: VerificationKeyStatus;
  validFrom: string;
  validUntil?: string;
}

export type SignalKeyResolver = (
  issuerId: string,
  keyId: string,
) => SignalVerificationKey | undefined | Promise<SignalVerificationKey | undefined>;

export type SignalVerificationFailureCode =
  | 'INVALID_PAYLOAD'
  | 'UNKNOWN_KEY'
  | 'ISSUER_MISMATCH'
  | 'ASSET_MISMATCH'
  | 'KEY_REVOKED'
  | 'KEY_NOT_VALID_AT_ISSUANCE'
  | 'SIGNAL_EXPIRED'
  | 'SIGNAL_NOT_YET_VALID'
  | 'INVALID_SIGNATURE';

export type SignalVerificationResult =
  | {
      valid: true;
      canonicalPayload: string;
      payloadDigestSha256: string;
      keyId: string;
      issuerId: string;
    }
  | {
      valid: false;
      code: SignalVerificationFailureCode;
      message: string;
    };

export interface VerifySignalOptions {
  now?: string | Date;
  expectedIssuerId?: string;
  expectedAssetSymbol?: string;
}

function parseSignalEvidenceRef(input: unknown, path: string): SignalEvidenceRef {
  const evidenceRaw = readObject(input, path);
  const url = readHttpUrl(evidenceRaw.url, `${path}.url`);
  const eventId = readOptionalNonEmptyString(evidenceRaw.eventId, `${path}.eventId`);
  let kind: SignalEvidenceRef['kind'];
  if (evidenceRaw.kind !== undefined) {
    if (
      evidenceRaw.kind !== 'primary_source' &&
      evidenceRaw.kind !== 'post' &&
      evidenceRaw.kind !== 'onchain_swap'
    ) {
      throw new TypeError(`${path}.kind must be "primary_source", "post", or "onchain_swap"`);
    }
    kind = evidenceRaw.kind;
  }
  const network =
    evidenceRaw.network === undefined
      ? undefined
      : readNetworkId(evidenceRaw.network, `${path}.network`);
  const txId = readOptionalNonEmptyString(evidenceRaw.txId, `${path}.txId`);
  const logIndex =
    evidenceRaw.logIndex === undefined
      ? undefined
      : readNonNegativeInteger(evidenceRaw.logIndex, `${path}.logIndex`);

  return {
    url,
    ...(eventId === undefined ? {} : { eventId }),
    ...(kind === undefined ? {} : { kind }),
    ...(network === undefined ? {} : { network }),
    ...(txId === undefined ? {} : { txId }),
    ...(logIndex === undefined ? {} : { logIndex }),
  };
}

export function parseUnsignedResearchSignal(input: unknown): UnsignedResearchSignal {
  const raw = readObject(input, 'signal.payload');
  const serializationVersion = raw.serializationVersion;
  if (
    serializationVersion !== SIGNAL_SERIALIZATION_VERSION &&
    serializationVersion !== SIGNAL_SERIALIZATION_VERSION_V2
  ) {
    throw new TypeError(
      `signal.payload.serializationVersion must be "${SIGNAL_SERIALIZATION_VERSION}" or "${SIGNAL_SERIALIZATION_VERSION_V2}"`,
    );
  }

  const issuerRaw = readObject(raw.issuer, 'signal.payload.issuer');
  if (issuerRaw.algorithm !== 'Ed25519') {
    throw new TypeError('signal.payload.issuer.algorithm must be "Ed25519"');
  }

  const outcome = raw.outcome;
  if (
    outcome !== 'BUY' &&
    outcome !== 'SELL' &&
    outcome !== 'HOLD' &&
    outcome !== 'INSUFFICIENT_EVIDENCE'
  ) {
    throw new TypeError(
      'signal.payload.outcome must be "BUY", "SELL", "HOLD", or "INSUFFICIENT_EVIDENCE"',
    );
  }

  const evidence = parseSignalEvidenceRef(raw.evidence, 'signal.payload.evidence');

  let linkedEvidence: SignalEvidenceRef[] | undefined;
  if (serializationVersion === SIGNAL_SERIALIZATION_VERSION) {
    if (raw.linkedEvidence !== undefined) {
      throw new TypeError('kantora.signal.v1 signals cannot include linkedEvidence');
    }
  } else {
    if (!Array.isArray(raw.linkedEvidence) || raw.linkedEvidence.length === 0) {
      throw new TypeError(
        'kantora.signal.v2 signals require a non-empty linkedEvidence array',
      );
    }
    linkedEvidence = raw.linkedEvidence.map((item, idx) =>
      parseSignalEvidenceRef(item, `signal.payload.linkedEvidence[${String(idx)}]`),
    );
  }

  const inferenceRaw = readObject(raw.inference, 'signal.payload.inference');
  const costRaw = readObject(inferenceRaw.cost, 'signal.payload.inference.cost');

  const observedAt = readIsoUtcTimestamp(raw.observedAt, 'signal.payload.observedAt');
  const issuedAt = readIsoUtcTimestamp(raw.issuedAt, 'signal.payload.issuedAt');
  const expiresAt = readIsoUtcTimestamp(raw.expiresAt, 'signal.payload.expiresAt');

  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new TypeError('signal.payload.expiresAt must be later than signal.payload.issuedAt');
  }

  return {
    serializationVersion,
    signalId: readNonEmptyString(raw.signalId, 'signal.payload.signalId'),
    eventId: readNonEmptyString(raw.eventId, 'signal.payload.eventId'),
    dataSource: readDataSource(raw.dataSource, 'signal.payload.dataSource'),
    issuer: {
      id: readNonEmptyString(issuerRaw.id, 'signal.payload.issuer.id'),
      keyId: readNonEmptyString(issuerRaw.keyId, 'signal.payload.issuer.keyId'),
      algorithm: 'Ed25519',
    },
    topic: readNonEmptyString(raw.topic, 'signal.payload.topic'),
    asset: parseEventAssetRef(raw.asset, 'signal.payload.asset'),
    outcome,
    summary: readNonEmptyString(raw.summary, 'signal.payload.summary'),
    evidence,
    ...(linkedEvidence === undefined ? {} : { linkedEvidence }),
    observedAt,
    issuedAt,
    expiresAt,
    inference: {
      model: readNonEmptyString(inferenceRaw.model, 'signal.payload.inference.model'),
      network: readNetworkId(inferenceRaw.network, 'signal.payload.inference.network'),
      latencyMs: readNonNegativeInteger(inferenceRaw.latencyMs, 'signal.payload.inference.latencyMs'),
      cost: {
        asset: readNonEmptyString(costRaw.asset, 'signal.payload.inference.cost.asset'),
        amountBaseUnits: readDecimalBaseUnits(
          costRaw.amountBaseUnits,
          'signal.payload.inference.cost.amountBaseUnits',
        ),
      },
    },
  };
}

export function parseSignedResearchSignal(input: unknown): SignedResearchSignal {
  const raw = readObject(input, 'signal');
  const payload = parseUnsignedResearchSignal(raw.payload);
  const signature = readNonEmptyString(raw.signature, 'signal.signature');
  const signatureBytes = base64UrlToBytes(signature, 'signal.signature');
  if (signatureBytes.byteLength !== 64) {
    throw new TypeError('signal.signature must decode to a 64-byte Ed25519 signature');
  }
  return { payload, signature };
}

export function parseSignalVerificationKey(input: unknown): SignalVerificationKey {
  const raw = readObject(input, 'verificationKey');
  if (raw.algorithm !== 'Ed25519') {
    throw new TypeError('verificationKey.algorithm must be "Ed25519"');
  }
  const status = raw.status;
  if (status !== 'active' && status !== 'rotated' && status !== 'revoked') {
    throw new TypeError('verificationKey.status must be "active", "rotated", or "revoked"');
  }

  const publicKeySpkiBase64 = readNonEmptyString(
    raw.publicKeySpkiBase64,
    'verificationKey.publicKeySpkiBase64',
  );
  const spkiBytes = base64ToBytes(publicKeySpkiBase64, 'verificationKey.publicKeySpkiBase64');
  if (spkiBytes.byteLength !== 44) {
    throw new TypeError(
      'verificationKey.publicKeySpkiBase64 must decode to a 44-byte Ed25519 SPKI public key',
    );
  }

  const validFrom = readIsoUtcTimestamp(raw.validFrom, 'verificationKey.validFrom');
  const validUntil =
    raw.validUntil === undefined
      ? undefined
      : readIsoUtcTimestamp(raw.validUntil, 'verificationKey.validUntil');
  if (validUntil !== undefined && Date.parse(validUntil) <= Date.parse(validFrom)) {
    throw new TypeError('verificationKey.validUntil must be later than verificationKey.validFrom');
  }

  return {
    issuerId: readNonEmptyString(raw.issuerId, 'verificationKey.issuerId'),
    keyId: readNonEmptyString(raw.keyId, 'verificationKey.keyId'),
    algorithm: 'Ed25519',
    publicKeySpkiBase64,
    status,
    validFrom,
    ...(validUntil === undefined ? {} : { validUntil }),
  };
}

export function canonicalizeSignalPayload(payload: UnsignedResearchSignal): string {
  const validated = parseUnsignedResearchSignal(payload);
  return `${validated.serializationVersion}\n${canonicalizeJson(validated)}`;
}

export async function signResearchSignal(
  payload: UnsignedResearchSignal,
  privateKeyPkcs8Base64: string,
): Promise<SignedResearchSignal> {
  const validated = parseUnsignedResearchSignal(payload);
  const canonical = canonicalizeSignalPayload(validated);
  const pkcs8Bytes = base64ToBytes(privateKeyPkcs8Base64, 'privateKeyPkcs8Base64');
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8Bytes, 'Ed25519', false, ['sign']);
  const signatureBuffer = await crypto.subtle.sign(
    'Ed25519',
    privateKey,
    new TextEncoder().encode(canonical),
  );
  return {
    payload: validated,
    signature: bytesToBase64Url(new Uint8Array(signatureBuffer)),
  };
}

function resolveFromKeyList(
  keys: readonly SignalVerificationKey[],
  issuerId: string,
  keyId: string,
): SignalVerificationKey | undefined {
  return keys.find((candidate) => candidate.issuerId === issuerId && candidate.keyId === keyId);
}

export async function verifySignedResearchSignal(
  signalInput: unknown,
  keySource: SignalVerificationKey | readonly SignalVerificationKey[] | SignalKeyResolver,
  options: VerifySignalOptions = {},
): Promise<SignalVerificationResult> {
  let signal: SignedResearchSignal;
  try {
    signal = parseSignedResearchSignal(signalInput);
  } catch (error) {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      message: error instanceof Error ? error.message : 'Invalid signed signal payload',
    };
  }

  const { payload } = signal;

  if (options.expectedIssuerId !== undefined && payload.issuer.id !== options.expectedIssuerId) {
    return {
      valid: false,
      code: 'ISSUER_MISMATCH',
      message: `Signal issuer "${payload.issuer.id}" does not match expected "${options.expectedIssuerId}"`,
    };
  }

  if (
    options.expectedAssetSymbol !== undefined &&
    payload.asset.symbol.toUpperCase() !== options.expectedAssetSymbol.toUpperCase()
  ) {
    return {
      valid: false,
      code: 'ASSET_MISMATCH',
      message: `Signal asset "${payload.asset.symbol}" does not match expected "${options.expectedAssetSymbol}"`,
    };
  }

  let resolvedRaw: SignalVerificationKey | undefined;
  if (typeof keySource === 'function') {
    resolvedRaw = await keySource(payload.issuer.id, payload.issuer.keyId);
  } else if (Array.isArray(keySource)) {
    resolvedRaw = resolveFromKeyList(keySource, payload.issuer.id, payload.issuer.keyId);
  } else {
    const singleKey = keySource as SignalVerificationKey;
    resolvedRaw =
      singleKey.issuerId === payload.issuer.id && singleKey.keyId === payload.issuer.keyId
        ? singleKey
        : undefined;
  }

  if (resolvedRaw === undefined) {
    return {
      valid: false,
      code: 'UNKNOWN_KEY',
      message: `No verification key found for issuer "${payload.issuer.id}" and keyId "${payload.issuer.keyId}"`,
    };
  }

  let verificationKey: SignalVerificationKey;
  try {
    verificationKey = parseSignalVerificationKey(resolvedRaw);
  } catch (error) {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      message: error instanceof Error ? error.message : 'Invalid verification key',
    };
  }

  if (verificationKey.status === 'revoked') {
    return {
      valid: false,
      code: 'KEY_REVOKED',
      message: `Verification key "${verificationKey.keyId}" has been revoked`,
    };
  }

  const issuedAtMs = Date.parse(payload.issuedAt);
  const keyValidFromMs = Date.parse(verificationKey.validFrom);
  const keyValidUntilMs =
    verificationKey.validUntil === undefined ? undefined : Date.parse(verificationKey.validUntil);

  if (
    issuedAtMs < keyValidFromMs ||
    (keyValidUntilMs !== undefined && issuedAtMs >= keyValidUntilMs)
  ) {
    return {
      valid: false,
      code: 'KEY_NOT_VALID_AT_ISSUANCE',
      message: `Verification key "${verificationKey.keyId}" was not valid at signal issuedAt ${payload.issuedAt}`,
    };
  }

  const nowMs =
    options.now === undefined
      ? Date.now()
      : options.now instanceof Date
        ? options.now.getTime()
        : Date.parse(readIsoUtcTimestamp(options.now, 'options.now'));

  if (Number.isNaN(nowMs)) {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      message: 'options.now must be a valid timestamp',
    };
  }

  if (nowMs < issuedAtMs) {
    return {
      valid: false,
      code: 'SIGNAL_NOT_YET_VALID',
      message: `Signal issuedAt ${payload.issuedAt} is in the future`,
    };
  }

  const expiresAtMs = Date.parse(payload.expiresAt);
  if (nowMs >= expiresAtMs) {
    return {
      valid: false,
      code: 'SIGNAL_EXPIRED',
      message: `Signal expired at ${payload.expiresAt}`,
    };
  }

  const canonicalPayload = canonicalizeSignalPayload(payload);
  const spkiBytes = base64ToBytes(
    verificationKey.publicKeySpkiBase64,
    'verificationKey.publicKeySpkiBase64',
  );
  const signatureBytes = base64UrlToBytes(signal.signature, 'signal.signature');

  let signatureValid: boolean;
  try {
    const publicKey = await crypto.subtle.importKey('spki', spkiBytes, 'Ed25519', false, [
      'verify',
    ]);
    signatureValid = await crypto.subtle.verify(
      'Ed25519',
      publicKey,
      signatureBytes,
      new TextEncoder().encode(canonicalPayload),
    );
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return {
      valid: false,
      code: 'INVALID_SIGNATURE',
      message: 'Ed25519 signature verification failed for canonical signal payload',
    };
  }

  return {
    valid: true,
    canonicalPayload,
    payloadDigestSha256: await sha256Hex(canonicalPayload),
    keyId: verificationKey.keyId,
    issuerId: verificationKey.issuerId,
  };
}
