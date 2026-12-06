import {
  normalizeChainAddress,
  readDataSource,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readStableXUserId,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  buildDirectXPostDeduplicationKey,
  buildProviderDeduplicationKey,
  parseDirectXTokenPost,
  parseKantoraEvent,
  type DirectXTokenPost,
  type EventAssetRef,
  type EventIntakeProvenance,
  type OfficialAnnouncementEvent,
  type UnsupportedClaimEvent,
} from '../../../../packages/contracts/src/events.mts';
import {
  normalizeXHandle,
  type XProfileSource,
} from '../../../../packages/contracts/src/trusted-sources.mts';
import { canonicalizePrimarySourceUrl } from './coindesk-rss.mts';

export const X_API_REQUIRED_PERMISSIONS = [
  'App-only OAuth 2.0 Bearer Token (or OAuth 2.0 user context)',
  'users.read (GET /2/users/by/username/:username)',
  'tweet.read (GET /2/users/:id/tweets)',
] as const;

export const X_RECENT_SEARCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_X_SEARCH_TERMS = [
  'HBAR',
  'Hedera',
  'WHBAR',
  'SAUCE',
  'SaucerSwap',
  'ETH',
  'Ethereum',
  'USDC',
  'Uniswap',
  '0.0.',
  '0x',
] as const;

export interface XRateLimitInfo {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
}

export interface XResolvedUser {
  id: string;
  username: string;
  name?: string;
}

export interface XRawTweet {
  id: string;
  author_id: string;
  text: string;
  created_at: string;
  referenced_tweets?: readonly {
    type: 'retweeted' | 'quoted' | 'replied_to';
    id: string;
  }[];
  entities?: {
    urls?: readonly {
      url?: string;
      expanded_url?: string;
      unwound_url?: string;
    }[];
  };
}

export interface XApiClientOptions {
  bearerToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface XTimelineResult {
  posts: readonly XRawTweet[];
  newestId: string | null;
  rateLimit: XRateLimitInfo;
}

export interface XSearchPageResult {
  posts: readonly XRawTweet[];
  newestId: string | null;
  nextToken: string | null;
  resultCount: number;
  rateLimit: XRateLimitInfo;
}

export interface XPostLookupResult {
  post: XRawTweet | null;
  author?: XResolvedUser;
  rateLimit: XRateLimitInfo;
}

export class XReadBudgetTracker {
  readonly maxPostsPerDay: number;
  #utcDay: string;
  #postsReturnedBeforeFilter = 0;

  constructor(maxPostsPerDay: number, now = new Date()) {
    if (!Number.isInteger(maxPostsPerDay) || maxPostsPerDay < 1) {
      throw new TypeError('maxPostsPerDay must be a positive integer');
    }
    this.maxPostsPerDay = maxPostsPerDay;
    this.#utcDay = now.toISOString().slice(0, 10);
  }

  get postsReturnedBeforeFilter(): number {
    return this.#postsReturnedBeforeFilter;
  }

  resetIfNewUtcDay(now = new Date()): void {
    const day = now.toISOString().slice(0, 10);
    if (day !== this.#utcDay) {
      this.#utcDay = day;
      this.#postsReturnedBeforeFilter = 0;
    }
  }

  canRead(minNeeded = 1, now = new Date()): boolean {
    this.resetIfNewUtcDay(now);
    return this.#postsReturnedBeforeFilter + minNeeded <= this.maxPostsPerDay;
  }

  remainingBudget(now = new Date()): number {
    this.resetIfNewUtcDay(now);
    return Math.max(0, this.maxPostsPerDay - this.#postsReturnedBeforeFilter);
  }

  consume(count: number, now = new Date()): void {
    this.resetIfNewUtcDay(now);
    if (!Number.isInteger(count) || count < 0) {
      throw new TypeError('count must be a non-negative integer');
    }
    this.#postsReturnedBeforeFilter += count;
  }
}

export function buildXRecentSearchQuery(
  handle: string,
  terms: readonly string[] = DEFAULT_X_SEARCH_TERMS,
): string {
  const cleanHandle = normalizeXHandle(handle, 'handle');
  const prefix = `from:${cleanHandle} -is:retweet`;
  const formattedTerms = terms
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .map((term) => (/\s/.test(term) && !term.startsWith('"') ? `"${term}"` : term));

  if (formattedTerms.length === 0) {
    return prefix;
  }

  const maxQueryLength = 512;
  const open = `${prefix} (`;
  let body = '';
  for (const term of formattedTerms) {
    const candidate = body.length === 0 ? term : `${body} OR ${term}`;
    if (open.length + candidate.length + 1 > maxQueryLength) {
      break;
    }
    body = candidate;
  }
  return body.length === 0 ? prefix : `${open}${body})`;
}

export function parseXPostUrl(rawUrl: string): { postId: string; handle?: string } {
  const trimmed = readNonEmptyString(rawUrl, 'url').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError('X post URL must be a valid URL');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname !== 'x.com' &&
    hostname !== 'www.x.com' &&
    hostname !== 'twitter.com' &&
    hostname !== 'www.twitter.com' &&
    hostname !== 'mobile.twitter.com' &&
    hostname !== 'mobile.x.com'
  ) {
    throw new TypeError('X post URL must use x.com or twitter.com');
  }
  const userMatch = /^\/([A-Za-z0-9_]{1,15})\/status\/([1-9]\d{0,24})(?:\/.*)?$/.exec(
    parsed.pathname,
  );
  if (userMatch !== null) {
    const handle = normalizeXHandle(userMatch[1], 'handle');
    const postId = readStableXUserId(userMatch[2], 'postId');
    return { postId, handle };
  }
  const webMatch = /^\/i\/web\/status\/([1-9]\d{0,24})(?:\/.*)?$/.exec(parsed.pathname);
  if (webMatch !== null) {
    return { postId: readStableXUserId(webMatch[1], 'postId') };
  }
  throw new TypeError('X post URL must match https://x.com/<handle>/status/<postId>');
}

export interface XSmokeTestResult {
  handle: string;
  authorId: string;
  displayName?: string;
  samplePost: {
    postId: string;
    authorId: string;
    permalink: string;
    createdAt: string;
    text: string;
  } | null;
  requiredPermissions: readonly string[];
  rateLimit: {
    userLookup: XRateLimitInfo;
    timelineLookup: XRateLimitInfo;
  };
}

export interface XTimelineIngestOptions {
  posts: readonly XRawTweet[];
  source: XProfileSource;
  observedAt: string;
  provenance?: EventIntakeProvenance;
  verifiedPrimaryDomains?: readonly string[];
  defaultAsset?: EventAssetRef;
  directPurchaseNetwork?: string;
}

export interface XTimelineIngestResult {
  events: (OfficialAnnouncementEvent | UnsupportedClaimEvent)[];
  directTokenPosts: DirectXTokenPost[];
  cursor: string | null;
}

const HEDERA_TOKEN_REGEX = /\b0\.0\.([1-9]\d{2,})\b/g;
const EVM_TOKEN_REGEX = /\b(0x[a-fA-F0-9]{40})\b/g;

function redactToken(message: string, bearerToken: string): string {
  if (bearerToken.length === 0) {
    return message;
  }
  return message.split(bearerToken).join('[REDACTED]');
}

export function parseXRateLimitHeaders(headers: Headers): XRateLimitInfo {
  const limitRaw = headers.get('x-rate-limit-limit');
  const remainingRaw = headers.get('x-rate-limit-remaining');
  const resetRaw = headers.get('x-rate-limit-reset');

  const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : null;
  const remaining =
    remainingRaw !== null && /^\d+$/.test(remainingRaw) ? Number(remainingRaw) : null;
  const resetEpoch = resetRaw !== null && /^\d+$/.test(resetRaw) ? Number(resetRaw) : null;
  const resetAt = resetEpoch !== null ? new Date(resetEpoch * 1000).toISOString() : null;

  return { limit, remaining, resetAt };
}

export function createXApiClient(options: XApiClientOptions) {
  const bearerToken = readNonEmptyString(options.bearerToken, 'options.bearerToken');
  const baseUrl = (options.baseUrl ?? 'https://api.x.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function requestJson(
    pathWithQuery: string,
    requestOptions: { allow404?: boolean } = {},
  ): Promise<{
    body: unknown;
    notFound: boolean;
    rateLimit: XRateLimitInfo;
  }> {
    let response: Response | undefined;
    let networkFailureDetail: string | undefined;
    try {
      response = await fetchImpl(`${baseUrl}${pathWithQuery}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'application/json',
        },
      });
    } catch (error) {
      networkFailureDetail =
        error instanceof Error ? redactToken(error.message, bearerToken) : 'Network error';
    }
    if (response === undefined) {
      throw new Error(`X API request failed: ${networkFailureDetail ?? 'Network error'}`);
    }

    const rateLimit = parseXRateLimitHeaders(response.headers);
    if (requestOptions.allow404 === true && response.status === 404) {
      return { body: null, notFound: true, rateLimit };
    }
    if (!response.ok) {
      const text = redactToken(await response.text(), bearerToken).slice(0, 300);
      throw new Error(`X API HTTP ${String(response.status)}: ${text}`);
    }

    return { body: (await response.json()) as unknown, notFound: false, rateLimit };
  }

  return {
    async resolveHandleToUser(handle: string): Promise<{
      user: XResolvedUser;
      rateLimit: XRateLimitInfo;
    }> {
      const normalized = normalizeXHandle(handle, 'handle');
      const { body, rateLimit } = await requestJson(
        `/2/users/by/username/${encodeURIComponent(normalized)}?user.fields=id,username,name`,
      );
      const data = (body as { data?: { id?: unknown; username?: unknown; name?: unknown } }).data;
      if (data === undefined) {
        throw new Error(`X handle "@${normalized}" could not be resolved`);
      }
      const user: XResolvedUser = {
        id: readStableXUserId(data.id, 'user.id'),
        username: normalizeXHandle(readNonEmptyString(data.username, 'user.username'), 'user.username'),
        ...(typeof data.name === 'string' && data.name.trim().length > 0
          ? { name: data.name.trim() }
          : {}),
      };
      return { user, rateLimit };
    },

    async fetchUserTimeline(
      xUserId: string,
      params: { sinceId?: string; maxResults?: number } = {},
    ): Promise<XTimelineResult> {
      const stableId = readStableXUserId(xUserId, 'xUserId');
      const query = new URLSearchParams({
        'tweet.fields': 'created_at,author_id,referenced_tweets,entities',
        max_results: String(params.maxResults ?? 10),
      });
      if (params.sinceId !== undefined && params.sinceId.length > 0) {
        query.set('since_id', params.sinceId);
      }

      const { body, rateLimit } = await requestJson(
        `/2/users/${encodeURIComponent(stableId)}/tweets?${query.toString()}`,
      );
      const parsed = body as { data?: XRawTweet[]; meta?: { newest_id?: string } };
      const posts = Array.isArray(parsed.data) ? parsed.data : [];
      const newestId =
        typeof parsed.meta?.newest_id === 'string'
          ? parsed.meta.newest_id
          : posts[0]?.id ?? null;

      return { posts, newestId, rateLimit };
    },

    async searchRecentPosts(params: {
      query: string;
      sinceId?: string;
      startTime?: string;
      nextToken?: string;
      maxResults?: number;
    }): Promise<XSearchPageResult> {
      const searchQuery = readNonEmptyString(params.query, 'params.query').trim();
      const maxResults = Math.min(100, Math.max(10, params.maxResults ?? 25));
      const query = new URLSearchParams({
        query: searchQuery,
        'tweet.fields': 'created_at,author_id,referenced_tweets,entities',
        max_results: String(maxResults),
      });
      if (params.sinceId !== undefined && params.sinceId.length > 0) {
        query.set('since_id', params.sinceId);
      } else if (params.startTime !== undefined && params.startTime.length > 0) {
        query.set('start_time', readIsoUtcTimestamp(params.startTime, 'params.startTime'));
      }
      if (params.nextToken !== undefined && params.nextToken.length > 0) {
        query.set('next_token', params.nextToken);
      }

      const { body, rateLimit } = await requestJson(`/2/tweets/search/recent?${query.toString()}`);
      const parsed = body as {
        data?: XRawTweet[];
        meta?: { newest_id?: string; next_token?: string; result_count?: number };
      };
      const posts = Array.isArray(parsed.data) ? parsed.data : [];
      const newestId =
        typeof parsed.meta?.newest_id === 'string'
          ? parsed.meta.newest_id
          : posts[0]?.id ?? null;
      const nextToken =
        typeof parsed.meta?.next_token === 'string' && parsed.meta.next_token.length > 0
          ? parsed.meta.next_token
          : null;
      const resultCount =
        typeof parsed.meta?.result_count === 'number' ? parsed.meta.result_count : posts.length;

      return { posts, newestId, nextToken, resultCount, rateLimit };
    },

    async fetchPostById(postId: string): Promise<XPostLookupResult> {
      const stablePostId = readStableXUserId(postId, 'postId');
      const query = new URLSearchParams({
        'tweet.fields': 'created_at,author_id,referenced_tweets,entities',
        expansions: 'author_id',
        'user.fields': 'id,username,name',
      });
      const { body, notFound, rateLimit } = await requestJson(
        `/2/tweets/${encodeURIComponent(stablePostId)}?${query.toString()}`,
        { allow404: true },
      );
      if (notFound || body === null) {
        return { post: null, rateLimit };
      }
      const parsed = body as {
        data?: XRawTweet;
        includes?: { users?: { id?: unknown; username?: unknown; name?: unknown }[] };
      };
      if (parsed.data === undefined || typeof parsed.data.id !== 'string') {
        return { post: null, rateLimit };
      }
      const authorEntry = parsed.includes?.users?.find((entry) => entry.id === parsed.data?.author_id);
      let author: XResolvedUser | undefined;
      if (
        authorEntry !== undefined &&
        typeof authorEntry.id === 'string' &&
        typeof authorEntry.username === 'string'
      ) {
        author = {
          id: readStableXUserId(authorEntry.id, 'user.id'),
          username: normalizeXHandle(authorEntry.username, 'user.username'),
          ...(typeof authorEntry.name === 'string' && authorEntry.name.trim().length > 0
            ? { name: authorEntry.name.trim() }
            : {}),
        };
      }
      return {
        post: parsed.data,
        ...(author === undefined ? {} : { author }),
        rateLimit,
      };
    },
  };
}

export async function runXHandleSmokeTest(options: {
  handle: string;
  bearerToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<XSmokeTestResult> {
  const client = createXApiClient(options);
  const { user, rateLimit: userLookup } = await client.resolveHandleToUser(options.handle);
  const { posts, rateLimit: timelineLookup } = await client.fetchUserTimeline(user.id, {
    maxResults: 5,
  });

  const firstOriginal =
    posts.find(
      (post) =>
        post.referenced_tweets === undefined || post.referenced_tweets.length === 0,
    ) ?? posts.at(0);

  return {
    handle: user.username,
    authorId: user.id,
    ...(user.name === undefined ? {} : { displayName: user.name }),
    samplePost:
      firstOriginal === undefined
        ? null
        : {
            postId: firstOriginal.id,
            authorId: readStableXUserId(firstOriginal.author_id, 'post.author_id'),
            permalink: `https://x.com/${user.username}/status/${firstOriginal.id}`,
            createdAt: readIsoUtcTimestamp(firstOriginal.created_at, 'post.created_at'),
            text: firstOriginal.text,
          },
    requiredPermissions: X_API_REQUIRED_PERMISSIONS,
    rateLimit: {
      userLookup,
      timelineLookup,
    },
  };
}

function isOriginalPost(post: XRawTweet): boolean {
  return post.referenced_tweets === undefined || post.referenced_tweets.length === 0;
}

function isRepost(post: XRawTweet): boolean {
  return (post.referenced_tweets ?? []).some((ref) => ref.type === 'retweeted');
}

function extractPrimaryAnnouncementUrl(
  post: XRawTweet,
  verifiedDomains: ReadonlySet<string>,
): string | null {
  for (const urlEntry of post.entities?.urls ?? []) {
    const candidate = urlEntry.unwound_url ?? urlEntry.expanded_url ?? urlEntry.url;
    if (candidate === undefined) {
      continue;
    }
    try {
      const canonical = canonicalizePrimarySourceUrl(candidate);
      const hostname = new URL(canonical).hostname.toLowerCase();
      if (
        verifiedDomains.has(hostname) ||
        Array.from(verifiedDomains).some((domain) => hostname.endsWith(`.${domain}`))
      ) {
        return canonical;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function extractCandidateTokenAddresses(
  text: string,
  network: string,
): { network: string; address: string }[] {
  const results: { network: string; address: string }[] = [];
  const seen = new Set<string>();

  if (network.startsWith('hedera')) {
    for (const match of text.matchAll(HEDERA_TOKEN_REGEX)) {
      const address = match[0];
      if (!seen.has(address)) {
        seen.add(address);
        results.push({ network, address });
      }
    }
  }

  for (const match of text.matchAll(EVM_TOKEN_REGEX)) {
    const raw = match[1];
    if (/^0x0{40}$/.test(raw)) {
      continue;
    }
    const normalized = normalizeChainAddress(raw);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      results.push({ network, address: normalized });
    }
  }

  return results;
}

export function ingestXTimelinePosts(options: XTimelineIngestOptions): XTimelineIngestResult {
  const observedAt = readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const dataSource: RecordDataSource = readDataSource(
    options.source.dataSource,
    'options.source.dataSource',
  );
  const directPurchaseNetwork = readNetworkId(
    options.directPurchaseNetwork ?? 'hedera-testnet',
    'options.directPurchaseNetwork',
  );
  const verifiedDomains = new Set(
    (options.verifiedPrimaryDomains ?? [
      'hedera.com',
      'saucerswap.finance',
      'coindesk.com',
      'uniswap.org',
      'blog.uniswap.org',
      'ethereum.org',
    ]).map((domain) => domain.toLowerCase()),
  );
  const defaultAsset: EventAssetRef = options.defaultAsset ?? {
    symbol: 'HBAR',
    network: directPurchaseNetwork,
    decimals: 8,
  };

  const events: (OfficialAnnouncementEvent | UnsupportedClaimEvent)[] = [];
  const directTokenPosts: DirectXTokenPost[] = [];
  const seenProviderIds = new Set<string>();
  const seenDirectKeys = new Set<string>();
  let newestId: string | null = null;

  for (const post of options.posts) {
    if (newestId === null || BigInt(post.id) > BigInt(newestId)) {
      newestId = post.id;
    }

    // Deduplicate reposts so retweets do not generate duplicate events or direct purchases.
    if (isRepost(post)) {
      continue;
    }

    const authorId = readStableXUserId(post.author_id, 'post.author_id');
    if (authorId !== options.source.xUserId) {
      continue;
    }

    if (seenProviderIds.has(post.id)) {
      continue;
    }
    seenProviderIds.add(post.id);

    const publishedAt = readIsoUtcTimestamp(post.created_at, 'post.created_at');
    const permalink = `https://x.com/${options.source.handle}/status/${post.id}`;
    const original = isOriginalPost(post);

    const candidateTokens = original
      ? extractCandidateTokenAddresses(post.text, directPurchaseNetwork)
      : [];

    for (const candidateToken of candidateTokens) {
      const dedupKey = buildDirectXPostDeduplicationKey(
        post.id,
        candidateToken.network,
        candidateToken.address,
      );
      if (seenDirectKeys.has(dedupKey)) {
        continue;
      }
      seenDirectKeys.add(dedupKey);
      directTokenPosts.push(
        parseDirectXTokenPost({
          postId: post.id,
          dataSource,
          sourceId: options.source.id,
          authorId,
          authorHandle: options.source.handle,
          permalink,
          text: post.text,
          publishedAt,
          observedAt,
          isOriginalPost: true,
          candidateToken,
          deduplicationKey: dedupKey,
        }),
      );
    }

    const resolvePostAsset = (text: string): EventAssetRef => {
      if (options.defaultAsset !== undefined) {
        return options.defaultAsset;
      }
      const upper = text.toUpperCase();
      const handle = options.source.handle.toLowerCase();
      const evmHandle = handle === 'uniswap' || handle === 'vitalikbuterin' || handle === 'ethereum';
      if (/\bSAUCE\b|\bSAUCERSWAP\b/.test(upper)) {
        return { symbol: 'SAUCE', network: 'hedera-testnet', decimals: 6 };
      }
      if (/\bHBAR\b|\bWHBAR\b|\bHEDERA\b/.test(upper)) {
        return { symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 };
      }
      if (/\bUSDC\b/.test(upper)) {
        return {
          symbol: 'USDC',
          network: evmHandle || /\bUNISWAP\b|\bETHEREUM\b|\bETH\b|\bWETH\b|\bSEPOLIA\b/.test(upper)
            ? 'ethereum-mainnet'
            : directPurchaseNetwork,
          decimals: 6,
        };
      }
      if (/\bWETH\b|\bETH\b|\bETHEREUM\b|\bUNISWAP\b|\bUNI\b/.test(upper)) {
        return { symbol: 'ETH', network: 'ethereum-mainnet', decimals: 18 };
      }
      if (/\bBTC\b|\bBITCOIN\b/.test(upper)) {
        return { symbol: 'BTC', network: 'ethereum-mainnet', decimals: 8 };
      }
      if (evmHandle) {
        return { symbol: 'ETH', network: 'ethereum-mainnet', decimals: 18 };
      }
      if (handle === 'hedera') {
        return { symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 };
      }
      return defaultAsset;
    };

    const resolvedAsset = resolvePostAsset(post.text);
    const primaryUrl = extractPrimaryAnnouncementUrl(post, verifiedDomains);
    const dedupKey = buildProviderDeduplicationKey('x_timeline', post.id);

    if (original && primaryUrl !== null) {
      const firstCandidate = candidateTokens.at(0);
      events.push(
        parseKantoraEvent({
          id: `evt:x:${dataSource}:${post.id}`,
          dataSource,
          sourceId: options.source.id,
          deduplicationKey: dedupKey,
          kind: 'official_announcement',
          validationOutcome: 'verified_announcement',
          asset: resolvedAsset,
          publishedAt,
          observedAt,
          summary: post.text.slice(0, 280),
          ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
          evidence: {
            kind: 'primary_source',
            url: primaryUrl,
            permalink,
            provider: 'x_timeline',
            providerEventId: post.id,
            authorId,
            isOriginalPost: original,
            ...(firstCandidate === undefined ? {} : { candidateToken: firstCandidate }),
          },
        }) as OfficialAnnouncementEvent,
      );
      continue;
    }

    // Without a verified primary announcement link or on-chain confirmation, claims stay in Research.
    events.push(
      parseKantoraEvent({
        id: `evt:x:${dataSource}:${post.id}`,
        dataSource,
        sourceId: options.source.id,
        deduplicationKey: dedupKey,
        kind: 'unsupported_claim',
        validationOutcome: 'unsupported_claim',
        asset: resolvedAsset,
        publishedAt,
        observedAt,
        summary: post.text.slice(0, 280),
        ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
        evidence: {
          kind: 'unverified_claim',
          url: permalink,
          permalink,
          provider: 'x_timeline',
          providerEventId: post.id,
          authorId,
          reason:
            'X post lacks a verified primary announcement source or confirmed on-chain transaction.',
        },
      }) as UnsupportedClaimEvent,
    );
  }

  return { events, directTokenPosts, cursor: newestId };
}
