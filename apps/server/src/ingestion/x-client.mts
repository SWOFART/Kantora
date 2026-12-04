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

  async function requestJson(pathWithQuery: string): Promise<{
    body: unknown;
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
    if (!response.ok) {
      const text = redactToken(await response.text(), bearerToken).slice(0, 300);
      throw new Error(`X API HTTP ${String(response.status)}: ${text}`);
    }

    return { body: (await response.json()) as unknown, rateLimit };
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
    (options.verifiedPrimaryDomains ?? ['hedera.com', 'saucerswap.finance', 'coindesk.com']).map(
      (domain) => domain.toLowerCase(),
    ),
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

    const primaryUrl = extractPrimaryAnnouncementUrl(post, verifiedDomains);
    const dedupKey = buildProviderDeduplicationKey('x_timeline', post.id);

    if (primaryUrl !== null) {
      const firstCandidate = candidateTokens.at(0);
      events.push(
        parseKantoraEvent({
          id: `evt:x:${dataSource}:${post.id}`,
          dataSource,
          sourceId: options.source.id,
          deduplicationKey: dedupKey,
          kind: 'official_announcement',
          validationOutcome: 'verified_announcement',
          asset: defaultAsset,
          publishedAt,
          observedAt,
          summary: post.text.slice(0, 280),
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
        asset: defaultAsset,
        publishedAt,
        observedAt,
        summary: post.text.slice(0, 280),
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
