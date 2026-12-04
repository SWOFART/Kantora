import {
  readDataSource,
  readIsoUtcTimestamp,
  readNonEmptyString,
  sha256Hex,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  buildProviderDeduplicationKey,
  parseKantoraEvent,
  type EventAssetRef,
  type OfficialAnnouncementEvent,
} from '../../../../packages/contracts/src/events.mts';

export interface ParsedRssItem {
  title: string;
  link: string;
  guid: string;
  pubDate: string;
  description?: string;
}

export interface CoinDeskIngestOptions {
  feedXml: string;
  sourceId: string;
  dataSource: RecordDataSource;
  observedAt: string;
  resolveAsset?: (item: ParsedRssItem) => EventAssetRef | null;
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
  'fbclid',
  'gclid',
]);

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTag(block: string, tagName: string): string | undefined {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = regex.exec(block);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const decoded = decodeXmlEntities(match[1]);
  return decoded.length > 0 ? decoded : undefined;
}

export function canonicalizePrimarySourceUrl(rawUrl: string): string {
  const parsed = new URL(readNonEmptyString(rawUrl, 'url'));
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError('Primary source URL must use http or https');
  }
  parsed.hash = '';
  const keptParams: [string, string][] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!TRACKING_PARAMS.has(key.toLowerCase())) {
      keptParams.push([key, value]);
    }
  }
  keptParams.sort(([a], [b]) => a.localeCompare(b));
  parsed.search = '';
  for (const [key, value] of keptParams) {
    parsed.searchParams.append(key, value);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  parsed.pathname = normalizedPath;
  return parsed.toString();
}

export function parseCoinDeskRssXml(feedXml: string): ParsedRssItem[] {
  const items: ParsedRssItem[] = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null = itemRegex.exec(feedXml);

  while (match !== null) {
    const block = match[1];
    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const guid = extractTag(block, 'guid') ?? link;
    const pubDate = extractTag(block, 'pubDate');
    const description = extractTag(block, 'description');

    if (title !== undefined && link !== undefined && guid !== undefined && pubDate !== undefined) {
      items.push({
        title,
        link,
        guid,
        pubDate,
        ...(description === undefined ? {} : { description }),
      });
    }
    match = itemRegex.exec(feedXml);
  }

  return items;
}

function defaultResolveAsset(item: ParsedRssItem): EventAssetRef | null {
  const haystack = `${item.title} ${item.description ?? ''}`.toUpperCase();
  if (/\bHBAR\b|\bHEDERA\b/.test(haystack)) {
    return { symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 };
  }
  if (/\bSAUCE\b|\bSAUCERSWAP\b/.test(haystack)) {
    return { symbol: 'SAUCE', network: 'hedera-testnet', decimals: 6 };
  }
  if (/\bETH\b|\bETHEREUM\b/.test(haystack)) {
    return { symbol: 'ETH', network: 'ethereum-sepolia', decimals: 18 };
  }
  return null;
}

export async function ingestCoinDeskRss(
  options: CoinDeskIngestOptions,
): Promise<{ events: OfficialAnnouncementEvent[]; cursor: string | null }> {
  const sourceId = readNonEmptyString(options.sourceId, 'options.sourceId');
  const dataSource = readDataSource(options.dataSource, 'options.dataSource');
  const observedAt = readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const resolveAsset = options.resolveAsset ?? defaultResolveAsset;

  const items = parseCoinDeskRssXml(options.feedXml);
  const seenCanonicalUrls = new Set<string>();
  const events: OfficialAnnouncementEvent[] = [];
  let newestTimestampMs = -1;
  let newestCursor: string | null = null;

  for (const item of items) {
    const parsedPubDateMs = Date.parse(item.pubDate);
    if (Number.isNaN(parsedPubDateMs)) {
      continue;
    }
    const publishedAt = new Date(parsedPubDateMs).toISOString();
    const canonicalUrl = canonicalizePrimarySourceUrl(item.link);

    // Deduplicate syndicated/reposted links within the same feed.
    if (seenCanonicalUrls.has(canonicalUrl)) {
      continue;
    }
    seenCanonicalUrls.add(canonicalUrl);

    const asset = resolveAsset(item);
    if (asset === null) {
      continue;
    }

    const urlDigest = (await sha256Hex(canonicalUrl)).slice(0, 16);
    const providerEventId = `coindesk-${urlDigest}`;
    const event = parseKantoraEvent({
      id: `evt:rss:${dataSource}:${urlDigest}`,
      dataSource,
      sourceId,
      deduplicationKey: buildProviderDeduplicationKey('coindesk_rss', providerEventId),
      kind: 'official_announcement',
      validationOutcome: 'verified_announcement',
      asset,
      publishedAt,
      observedAt,
      summary: item.title,
      evidence: {
        kind: 'primary_source',
        url: canonicalUrl,
        permalink: canonicalUrl,
        provider: 'coindesk_rss',
        providerEventId,
      },
    }) as OfficialAnnouncementEvent;

    events.push(event);
    if (parsedPubDateMs > newestTimestampMs) {
      newestTimestampMs = parsedPubDateMs;
      newestCursor = publishedAt;
    }
  }

  return { events, cursor: newestCursor };
}
