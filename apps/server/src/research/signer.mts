import {
  bytesToBase64,
  readIsoUtcTimestamp,
  readNonEmptyString,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseSignalVerificationKey,
  signResearchSignal,
  type SignalVerificationKey,
  type SignedResearchSignal,
  type UnsignedResearchSignal,
} from '../../../../packages/contracts/src/signed-signals.mts';

export interface Ed25519KeyMaterial {
  verificationKey: SignalVerificationKey;
  privateKeyPkcs8Base64: string;
}

export async function generateEd25519KeyPair(params: {
  issuerId: string;
  keyId: string;
  validFrom?: string;
}): Promise<Ed25519KeyMaterial> {
  const issuerId = readNonEmptyString(params.issuerId, 'params.issuerId');
  const keyId = readNonEmptyString(params.keyId, 'params.keyId');
  const validFrom =
    params.validFrom === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(params.validFrom, 'params.validFrom');

  const keyPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));

  const verificationKey = parseSignalVerificationKey({
    issuerId,
    keyId,
    algorithm: 'Ed25519',
    publicKeySpkiBase64: bytesToBase64(spki),
    status: 'active',
    validFrom,
  });

  return {
    verificationKey,
    privateKeyPkcs8Base64: bytesToBase64(pkcs8),
  };
}

export class ResearchKeyRing {
  readonly #issuerId: string;
  readonly #publicKeys = new Map<string, SignalVerificationKey>();
  readonly #privateKeys = new Map<string, string>();
  #activeKeyId: string;

  constructor(initialKey: Ed25519KeyMaterial) {
    const validated = parseSignalVerificationKey(initialKey.verificationKey);
    if (validated.status !== 'active') {
      throw new TypeError('Initial ResearchKeyRing key must have status "active"');
    }
    this.#issuerId = validated.issuerId;
    this.#activeKeyId = validated.keyId;
    this.#publicKeys.set(validated.keyId, validated);
    this.#privateKeys.set(
      validated.keyId,
      readNonEmptyString(initialKey.privateKeyPkcs8Base64, 'initialKey.privateKeyPkcs8Base64'),
    );
  }

  get issuerId(): string {
    return this.#issuerId;
  }

  getActiveVerificationKey(): SignalVerificationKey {
    const key = this.#publicKeys.get(this.#activeKeyId);
    if (key === undefined) {
      throw new Error(`Active verification key "${this.#activeKeyId}" is missing`);
    }
    return key;
  }

  listVerificationKeys(): readonly SignalVerificationKey[] {
    return Array.from(this.#publicKeys.values());
  }

  resolveVerificationKey = (
    issuerId: string,
    keyId: string,
  ): SignalVerificationKey | undefined => {
    if (issuerId !== this.#issuerId) {
      return undefined;
    }
    return this.#publicKeys.get(keyId);
  };

  rotateKey(nextKey: Ed25519KeyMaterial, rotatedAt: string): SignalVerificationKey {
    const validatedNext = parseSignalVerificationKey(nextKey.verificationKey);
    if (validatedNext.issuerId !== this.#issuerId) {
      throw new TypeError(
        `Rotated key issuer "${validatedNext.issuerId}" does not match "${this.#issuerId}"`,
      );
    }
    if (this.#publicKeys.has(validatedNext.keyId)) {
      throw new TypeError(`Key "${validatedNext.keyId}" already exists in ResearchKeyRing`);
    }
    const rotationInstant = readIsoUtcTimestamp(rotatedAt, 'rotatedAt');
    const previous = this.getActiveVerificationKey();

    // Keep previous public key resolvable for signals issued before rotation.
    const rotatedPrevious = parseSignalVerificationKey({
      ...previous,
      status: 'rotated',
      validUntil: rotationInstant,
    });
    this.#publicKeys.set(previous.keyId, rotatedPrevious);
    this.#privateKeys.delete(previous.keyId);

    const activeNext = parseSignalVerificationKey({
      ...validatedNext,
      status: 'active',
    });
    this.#publicKeys.set(activeNext.keyId, activeNext);
    this.#privateKeys.set(
      activeNext.keyId,
      readNonEmptyString(nextKey.privateKeyPkcs8Base64, 'nextKey.privateKeyPkcs8Base64'),
    );
    this.#activeKeyId = activeNext.keyId;
    return activeNext;
  }

  registerHistoricalKey(key: SignalVerificationKey): SignalVerificationKey {
    const validated = parseSignalVerificationKey(key);
    if (validated.issuerId !== this.#issuerId) {
      throw new TypeError(
        `Historical key issuer "${validated.issuerId}" does not match "${this.#issuerId}"`,
      );
    }
    if (validated.status === 'active') {
      throw new TypeError('Historical keys must have status "rotated" or "revoked"');
    }
    if (this.#publicKeys.has(validated.keyId)) {
      throw new TypeError(`Key "${validated.keyId}" already exists in ResearchKeyRing`);
    }
    this.#publicKeys.set(validated.keyId, validated);
    return validated;
  }

  revokeKey(keyId: string): SignalVerificationKey {
    const existing = this.#publicKeys.get(keyId);
    if (existing === undefined) {
      throw new TypeError(`Unknown keyId "${keyId}"`);
    }
    const revoked = parseSignalVerificationKey({
      ...existing,
      status: 'revoked',
    });
    this.#publicKeys.set(keyId, revoked);
    this.#privateKeys.delete(keyId);
    return revoked;
  }

  async signSignal(
    unsignedWithoutIssuer: Omit<UnsignedResearchSignal, 'issuer'>,
  ): Promise<SignedResearchSignal> {
    const activePublic = this.getActiveVerificationKey();
    if (activePublic.status !== 'active') {
      throw new Error(`Active key "${activePublic.keyId}" is not active`);
    }
    const privateKey = this.#privateKeys.get(activePublic.keyId);
    if (privateKey === undefined) {
      throw new Error(`Private key for "${activePublic.keyId}" is unavailable`);
    }

    const fullPayload: UnsignedResearchSignal = {
      ...unsignedWithoutIssuer,
      issuer: {
        id: this.#issuerId,
        keyId: activePublic.keyId,
        algorithm: 'Ed25519',
      },
    };
    return signResearchSignal(fullPayload, privateKey);
  }
}
