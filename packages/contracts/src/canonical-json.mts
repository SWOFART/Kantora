export type RecordDataSource = 'fixture' | 'live';

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DECIMAL_BASE_UNITS_REGEX = /^(?:0|[1-9]\d*)$/;
const HEDERA_ID_REGEX = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:[1-9]\d*)$/;
const EVM_ADDRESS_REGEX = /^0x[\da-fA-F]{40}$/;
const ZERO_EVM_ADDRESS_REGEX = /^0x0{40}$/;
const X_USER_ID_REGEX = /^[1-9]\d{0,24}$/;
const NETWORK_ID_REGEX = /^[a-z][a-z0-9-]{1,62}$/;

export function readObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function readNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${path} must be a non-empty string`);
  }
  return value;
}

export function readOptionalNonEmptyString(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readNonEmptyString(value, path);
}

export function readIsoUtcTimestamp(value: unknown, path: string): string {
  const raw = readNonEmptyString(value, path);
  if (!ISO_UTC_REGEX.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw new TypeError(`${path} must be a valid ISO-8601 UTC timestamp ending in Z`);
  }
  return raw;
}

export function readDecimalBaseUnits(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DECIMAL_BASE_UNITS_REGEX.test(value)) {
    throw new TypeError(`${path} must be a non-negative base-10 integer string`);
  }
  return value;
}

export function readPositiveBaseUnits(value: unknown, path: string): string {
  const raw = readDecimalBaseUnits(value, path);
  if (raw === '0') {
    throw new TypeError(`${path} must be greater than zero`);
  }
  return raw;
}

export function readNonNegativeInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${path} must be a non-negative integer`);
  }
  return value;
}

export function readPositiveInteger(value: unknown, path: string): number {
  const parsed = readNonNegativeInteger(value, path);
  if (parsed === 0) {
    throw new TypeError(`${path} must be a positive integer`);
  }
  return parsed;
}

export function readHttpUrl(value: unknown, path: string): string {
  const raw = readNonEmptyString(value, path);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${path} must be a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(`${path} must use http or https`);
  }
  return raw;
}

export function readDataSource(value: unknown, path: string): RecordDataSource {
  if (value !== 'fixture' && value !== 'live') {
    throw new TypeError(`${path} must be "fixture" or "live"`);
  }
  return value;
}

export function readNetworkId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !NETWORK_ID_REGEX.test(value)) {
    throw new TypeError(`${path} must be a lowercase network identifier (e.g. hedera-testnet)`);
  }
  return value;
}

export function readHederaEntityId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !HEDERA_ID_REGEX.test(value)) {
    throw new TypeError(`${path} must be a numeric Hedera entity ID`);
  }
  return value;
}

export function readEvmAddress(value: unknown, path: string): string {
  if (typeof value !== 'string' || !EVM_ADDRESS_REGEX.test(value) || ZERO_EVM_ADDRESS_REGEX.test(value)) {
    throw new TypeError(`${path} must be a nonzero EVM address`);
  }
  return value;
}

export function readWalletOrTokenAddress(value: unknown, path: string): string {
  const raw = readNonEmptyString(value, path);
  if (HEDERA_ID_REGEX.test(raw)) {
    return raw;
  }
  if (EVM_ADDRESS_REGEX.test(raw) && !ZERO_EVM_ADDRESS_REGEX.test(raw)) {
    return raw;
  }
  throw new TypeError(`${path} must be a numeric Hedera entity ID or nonzero EVM address`);
}

export function normalizeChainAddress(address: string): string {
  return EVM_ADDRESS_REGEX.test(address) ? address.toLowerCase() : address;
}

export function readStableXUserId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !X_USER_ID_REGEX.test(value)) {
    throw new TypeError(`${path} must be a stable numeric X user ID`);
  }
  return value;
}

function canonicalizeValue(value: unknown, path: string): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must be a finite number`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item: unknown, index) => {
      if (item === undefined) {
        return 'null';
      }
      return canonicalizeValue(item, `${path}[${String(index)}]`);
    });
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const entryValue = record[key];
      if (entryValue === undefined) {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalizeValue(entryValue, `${path}.${key}`)}`);
    }
    return `{${entries.join(',')}}`;
  }
  throw new TypeError(`${path} contains an unsupported JSON type`);
}

export function canonicalizeJson(value: unknown): string {
  return canonicalizeValue(value, '$');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64ToBytes(encoded: string, path = 'base64'): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== 'string' || encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new TypeError(`${path} must be valid base64`);
  }
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new TypeError(`${path} must be valid base64`);
  }
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(encoded: string, path = 'base64url'): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== 'string' || encoded.length === 0 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new TypeError(`${path} must be valid base64url`);
  }
  const remainder = encoded.length % 4;
  if (remainder === 1) {
    throw new TypeError(`${path} has invalid base64url length`);
  }
  const padded = `${encoded.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat(remainder === 0 ? 0 : 4 - remainder)}`;
  return base64ToBytes(padded, path);
}

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}
