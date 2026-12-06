import {
  normalizeChainAddress,
  readHttpUrl,
  readNonEmptyString,
  readOptionalNonEmptyString,
  readWalletOrTokenAddress,
  sha256Hex,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  buildProviderDeduplicationKey,
  parseKantoraEvent,
  type EventAssetRef,
  type KantoraEvent,
} from '../../../../packages/contracts/src/events.mts';
import type { WalletSource } from '../../../../packages/contracts/src/trusted-sources.mts';
import {
  createEthereumMainnetClient,
  DEFAULT_ETHERSCAN_TX_BASE_URL,
  DEFAULT_ETHEREUM_KNOWN_ASSETS,
  DEFAULT_ETHEREUM_MAINNET_POOLS,
  type EthereumWalletClient,
} from './ethereum-client.mts';
import type { DurableIngestionStore } from './event-store.mts';
import type { HederaMirrorClient } from './live-fetchers.mts';
import type { SourceAuthContext, TrustedSourceStore } from './trusted-sources.mts';
import {
  classifyEvmTransactionReceipt,
  classifyHederaMirrorTransaction,
  ERC20_TRANSFER_TOPIC,
  type EvmTransactionReceipt,
  type SupportedPoolConfig,
} from './wallet-activity.mts';
import {
  ingestXTimelinePosts,
  parseXPostUrl,
  type XPostLookupResult,
  type XRawTweet,
  type XResolvedUser,
} from './x-client.mts';

export interface ManualImportDependencies {
  trustedSources: TrustedSourceStore;
  ingestionStore: DurableIngestionStore;
  mirrorClient?: HederaMirrorClient;
  ethereumClient?: EthereumWalletClient;
  supportedHederaPools?: readonly SupportedPoolConfig[];
  supportedEthereumPools?: readonly SupportedPoolConfig[];
  ethereumKnownAssets?: readonly (EventAssetRef & { address: string })[];
  knownExchangeAddresses?: Readonly<Record<string, string>>;
  fetchXPostById?: (postId: string) => Promise<XPostLookupResult>;
  publicBaseUrl?: string;
  now?: () => Date;
}

function receiptMentionsWallet(receipt: EvmTransactionReceipt, walletAddress: string): boolean {
  const target = normalizeChainAddress(walletAddress);
  if (receipt.from !== undefined && normalizeChainAddress(receipt.from) === target) {
    return true;
  }
  if (typeof receipt.to === 'string' && normalizeChainAddress(receipt.to) === target) {
    return true;
  }
  const padded = `0x${target.slice(2).padStart(64, '0')}`;
  for (const log of receipt.logs) {
    if (log.topics.at(0)?.toLowerCase() === ERC20_TRANSFER_TOPIC) {
      if (log.topics.at(1)?.toLowerCase() === padded || log.topics.at(2)?.toLowerCase() === padded) {
        return true;
      }
    }
  }
  return false;
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Validates an owner-relayed X API v2 lookup payload of the shape
 * `{ post: { id, author_id, text, created_at, referenced_tweets?, entities? }, author?: { id, username, name? } }`.
 */
export function parseRelayedXLookup(raw: unknown, expectedPostId: string): XPostLookupResult {
  const record = readRecord(raw, 'body.relayedLookup');
  const post = readRecord(record.post, 'body.relayedLookup.post');
  const id = readNonEmptyString(post.id, 'body.relayedLookup.post.id');
  if (id !== expectedPostId) {
    throw new TypeError('body.relayedLookup.post.id must match the post ID in body.url');
  }
  const authorId = readNonEmptyString(post.author_id, 'body.relayedLookup.post.author_id');
  if (!/^\d+$/.test(authorId)) {
    throw new TypeError('body.relayedLookup.post.author_id must be a numeric X user ID');
  }
  const text = readNonEmptyString(post.text, 'body.relayedLookup.post.text');
  const createdAt = readNonEmptyString(post.created_at, 'body.relayedLookup.post.created_at');
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new TypeError('body.relayedLookup.post.created_at must be an ISO timestamp');
  }
  let referencedTweets: XRawTweet['referenced_tweets'];
  if (post.referenced_tweets !== undefined) {
    if (!Array.isArray(post.referenced_tweets)) {
      throw new TypeError('body.relayedLookup.post.referenced_tweets must be an array');
    }
    referencedTweets = post.referenced_tweets.map((entry, index) => {
      const ref = readRecord(entry, `body.relayedLookup.post.referenced_tweets[${String(index)}]`);
      if (ref.type !== 'retweeted' && ref.type !== 'quoted' && ref.type !== 'replied_to') {
        throw new TypeError('referenced_tweets[].type must be retweeted, quoted, or replied_to');
      }
      return { type: ref.type, id: readNonEmptyString(ref.id, 'referenced_tweets[].id') };
    });
  }
  let entities: XRawTweet['entities'];
  if (post.entities !== undefined) {
    const rawEntities = readRecord(post.entities, 'body.relayedLookup.post.entities');
    if (rawEntities.urls !== undefined) {
      if (!Array.isArray(rawEntities.urls)) {
        throw new TypeError('body.relayedLookup.post.entities.urls must be an array');
      }
      entities = {
        urls: rawEntities.urls.map((entry) => {
          const url = readRecord(entry, 'entities.urls[]');
          return {
            ...(typeof url.url === 'string' ? { url: url.url } : {}),
            ...(typeof url.expanded_url === 'string' ? { expanded_url: url.expanded_url } : {}),
            ...(typeof url.unwound_url === 'string' ? { unwound_url: url.unwound_url } : {}),
          };
        }),
      };
    }
  }
  let author: XResolvedUser | undefined;
  if (record.author !== undefined) {
    const rawAuthor = readRecord(record.author, 'body.relayedLookup.author');
    const authorRecordId = readNonEmptyString(rawAuthor.id, 'body.relayedLookup.author.id');
    if (authorRecordId !== authorId) {
      throw new TypeError('body.relayedLookup.author.id must match post.author_id');
    }
    author = {
      id: authorRecordId,
      username: readNonEmptyString(rawAuthor.username, 'body.relayedLookup.author.username'),
      ...(typeof rawAuthor.name === 'string' && rawAuthor.name.length > 0 ? { name: rawAuthor.name } : {}),
    };
  }
  return {
    post: {
      id,
      author_id: authorId,
      text,
      created_at: createdAt,
      ...(referencedTweets === undefined ? {} : { referenced_tweets: referencedTweets }),
      ...(entities === undefined ? {} : { entities }),
    },
    ...(author === undefined ? {} : { author }),
    rateLimit: { limit: null, remaining: null, resetAt: null },
  };
}

export async function handleManualImport(
  body: Record<string, unknown>,
  auth: SourceAuthContext,
  deps: ManualImportDependencies,
): Promise<{ status: number; body: unknown }> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();

  let kind: 'x_post' | 'transaction' | 'unverified_text';
  if (body.kind === 'x_post' || body.kind === 'transaction' || body.kind === 'unverified_text') {
    kind = body.kind;
  } else if (body.kind === undefined) {
    if (typeof body.url === 'string' && /x\.com|twitter\.com/i.test(body.url)) {
      kind = 'x_post';
    } else if (typeof body.txHash === 'string') {
      kind = 'transaction';
    } else if (typeof body.text === 'string') {
      kind = 'unverified_text';
    } else {
      throw new TypeError('body.kind must be "x_post", "transaction", or "unverified_text"');
    }
  } else {
    throw new TypeError('body.kind must be "x_post", "transaction", or "unverified_text"');
  }

  if (kind === 'x_post') {
    const rawUrl = readNonEmptyString(body.url, 'body.url');
    const { postId, handle: urlHandle } = parseXPostUrl(rawUrl);
    let lookup: XPostLookupResult;
    if (deps.fetchXPostById !== undefined) {
      // Server-side X lookup is authoritative whenever it is configured.
      lookup = await deps.fetchXPostById(postId);
    } else if (body.relayedLookup !== undefined) {
      // Owner relay: an owner-authenticated client fetched the post from the
      // X API v2 itself and forwards the raw payload. Only accepted when the
      // server has no X credentials of its own.
      lookup = parseRelayedXLookup(body.relayedLookup, postId);
    } else {
      return {
        status: 503,
        body: {
          code: 'X_POST_LOOKUP_UNAVAILABLE',
          message: 'X post lookup is not configured on this server',
        },
      };
    }
    if (lookup.post === null) {
      return {
        status: 404,
        body: {
          code: 'X_POST_NOT_FOUND',
          message: `X post "${postId}" was not found`,
        },
      };
    }

    const authorId = lookup.post.author_id;
    const sources = await deps.trustedSources.listSources('live');
    let xSource = sources.find(
      (source) => source.kind === 'x_profile' && source.xUserId === authorId,
    );
    if (xSource === undefined) {
      const handle = lookup.author?.username ?? urlHandle;
      if (handle === undefined) {
        throw new TypeError('Could not determine X author handle for manual post import');
      }
      xSource = await deps.trustedSources.addXProfileSource(
        {
          dataSource: 'live',
          xUserId: authorId,
          handle,
          ...(lookup.author?.name === undefined ? {} : { displayName: lookup.author.name }),
          now: nowIso,
        },
        auth,
      );
    }

    if (xSource.kind !== 'x_profile') {
      throw new TypeError('Resolved source is not an X profile');
    }

    const ingested = ingestXTimelinePosts({
      posts: [lookup.post],
      source: xSource,
      observedAt: nowIso,
      provenance: 'manual_import',
    });
    const firstEvent = ingested.events.at(0);
    if (firstEvent === undefined) {
      return {
        status: 400,
        body: {
          code: 'INVALID_REQUEST',
          message: 'X post is a repost and cannot be imported as original evidence',
        },
      };
    }

    const persisted = await deps.ingestionStore.persistEventsWithCursor({
      sourceId: xSource.id,
      cursor: null,
      events: ingested.events,
      directTokenPosts: ingested.directTokenPosts,
      completedAt: nowIso,
    });
    const event = persisted.inserted.at(0) ?? persisted.duplicates.at(0) ?? firstEvent;
    return {
      status: persisted.inserted.length > 0 ? 201 : 200,
      body: {
        event,
        deduplicated: persisted.inserted.length === 0,
        eventUrl: `/events/${encodeURIComponent(event.id)}`,
      },
    };
  }

  if (kind === 'transaction') {
    const network = readNonEmptyString(body.network, 'body.network').trim().toLowerCase();
    const txHash = readNonEmptyString(body.txHash, 'body.txHash').trim();
    const walletAddressRaw = readOptionalNonEmptyString(body.walletAddress, 'body.walletAddress');
    const walletAddressNormalized =
      walletAddressRaw === undefined
        ? undefined
        : normalizeChainAddress(readWalletOrTokenAddress(walletAddressRaw, 'body.walletAddress'));
    const sources = await deps.trustedSources.listSources('live');
    const networkWallets = sources.filter(
      (source): source is WalletSource => source.kind === 'wallet' && source.network === network,
    );

    if (network === 'hedera-testnet' || network === 'hedera-mainnet') {
      if (deps.mirrorClient === undefined) {
        return {
          status: 503,
          body: {
            code: 'HEDERA_MIRROR_UNAVAILABLE',
            message: 'Hedera Mirror Node client is not configured',
          },
        };
      }
      const tx = await deps.mirrorClient.fetchTransactionById(txHash, {
        includeChildTokenTransfers: true,
      });
      if (tx === null) {
        return {
          status: 404,
          body: {
            code: 'TX_NOT_FOUND',
            message: `Hedera transaction "${txHash}" was not found`,
          },
        };
      }
      if (tx.result !== 'SUCCESS') {
        return {
          status: 400,
          body: {
            code: 'TX_FAILED',
            message: `Hedera transaction status is "${tx.result}"`,
          },
        };
      }

      let walletSource =
        walletAddressNormalized !== undefined
          ? networkWallets.find((w) => normalizeChainAddress(w.address) === walletAddressNormalized)
          : networkWallets.find((w) => {
              const target = normalizeChainAddress(w.address);
              return (
                tx.token_transfers?.some((t) => normalizeChainAddress(t.account) === target) ||
                tx.transfers?.some((t) => normalizeChainAddress(t.account) === target)
              );
            });

      if (walletSource === undefined) {
        if (walletAddressNormalized === undefined) {
          throw new TypeError(
            'body.walletAddress is required when the transaction wallet is not yet watched',
          );
        }
        const created = await deps.trustedSources.addWalletSource(
          {
            dataSource: 'live',
            network,
            address: walletAddressNormalized,
            now: nowIso,
          },
          auth,
        );
        walletSource = created;
      }

      const classified = classifyHederaMirrorTransaction(tx, {
        sourceId: walletSource.id,
        dataSource: 'live',
        network,
        observedWalletAddress: walletSource.address,
        supportedPools: deps.supportedHederaPools ?? [],
        observedAt: nowIso,
        hashScanNetworkSegment: network === 'hedera-mainnet' ? 'mainnet' : 'testnet',
      });
      if (classified === null) {
        return {
          status: 400,
          body: {
            code: 'NO_WALLET_FLOW',
            message: 'Transaction produced no tracked asset flow for the specified wallet',
          },
        };
      }
      const importedEvent = parseKantoraEvent({ ...classified, provenance: 'manual_import' });
      const persisted = await deps.ingestionStore.persistEventsWithCursor({
        sourceId: walletSource.id,
        cursor: null,
        events: [importedEvent],
        completedAt: nowIso,
      });
      const event = persisted.inserted.at(0) ?? persisted.duplicates.at(0) ?? importedEvent;
      return {
        status: persisted.inserted.length > 0 ? 201 : 200,
        body: {
          event,
          deduplicated: persisted.inserted.length === 0,
          eventUrl: `/events/${encodeURIComponent(event.id)}`,
        },
      };
    }

    if (network === 'ethereum-mainnet') {
      const ethClient = deps.ethereumClient ?? createEthereumMainnetClient();
      const receipt = await ethClient.fetchFinalizedTransactionReceipt(txHash);
      if (receipt === null) {
        return {
          status: 404,
          body: {
            code: 'TX_NOT_FOUND',
            message: `Ethereum transaction "${txHash}" was not found`,
          },
        };
      }
      if (!receipt.finalized) {
        return {
          status: 409,
          body: {
            code: 'TX_NOT_FINALIZED',
            message: `Ethereum transaction "${txHash}" is not finalized yet`,
          },
        };
      }

      let walletSource =
        walletAddressNormalized !== undefined
          ? networkWallets.find((w) => normalizeChainAddress(w.address) === walletAddressNormalized)
          : networkWallets.find((w) => receiptMentionsWallet(receipt, w.address));

      if (walletSource === undefined) {
        if (walletAddressNormalized === undefined) {
          throw new TypeError(
            'body.walletAddress is required when the transaction wallet is not yet watched',
          );
        }
        const created = await deps.trustedSources.addWalletSource(
          {
            dataSource: 'live',
            network,
            address: walletAddressNormalized,
            now: nowIso,
          },
          auth,
        );
        walletSource = created;
      }

      const classified = classifyEvmTransactionReceipt(receipt, {
        sourceId: walletSource.id,
        dataSource: 'live',
        network: 'ethereum-mainnet',
        observedWalletAddress: walletSource.address,
        supportedPools: deps.supportedEthereumPools ?? DEFAULT_ETHEREUM_MAINNET_POOLS,
        knownAssets: deps.ethereumKnownAssets ?? DEFAULT_ETHEREUM_KNOWN_ASSETS,
        explorerTxBaseUrl: DEFAULT_ETHERSCAN_TX_BASE_URL,
        observedAt: nowIso,
        ...(deps.knownExchangeAddresses === undefined
          ? {}
          : { knownExchangeAddresses: deps.knownExchangeAddresses }),
      });
      if (classified === null) {
        return {
          status: 400,
          body: {
            code: 'NO_WALLET_FLOW',
            message: 'Transaction produced no tracked asset flow for the specified wallet',
          },
        };
      }
      const importedEvent = parseKantoraEvent({ ...classified, provenance: 'manual_import' });
      const persisted = await deps.ingestionStore.persistEventsWithCursor({
        sourceId: walletSource.id,
        cursor: null,
        events: [importedEvent],
        completedAt: nowIso,
      });
      const event = persisted.inserted.at(0) ?? persisted.duplicates.at(0) ?? importedEvent;
      return {
        status: persisted.inserted.length > 0 ? 201 : 200,
        body: {
          event,
          deduplicated: persisted.inserted.length === 0,
          eventUrl: `/events/${encodeURIComponent(event.id)}`,
        },
      };
    }

    throw new TypeError(`Unsupported transaction import network "${network}"`);
  }

  // kind === 'unverified_text'
  const text = readNonEmptyString(body.text, 'body.text').trim();
  if (text.length > 2000) {
    throw new TypeError('body.text must be 2000 characters or fewer');
  }
  const rawUrl = readOptionalNonEmptyString(body.url, 'body.url')?.trim();
  const baseOrigin = (deps.publicBaseUrl ?? 'https://kantora.kapustazh.dev').replace(/\/+$/, '');
  const evidenceUrl =
    rawUrl === undefined
      ? `${baseOrigin}/#/activity`
      : readHttpUrl(rawUrl, 'body.url');
  const assetSymbol =
    readOptionalNonEmptyString(body.assetSymbol, 'body.assetSymbol')?.trim().toUpperCase() ??
    'HBAR';
  const requestedSourceId = readOptionalNonEmptyString(body.sourceId, 'body.sourceId')?.trim();
  let manualSourceId = 'src:manual:live';
  if (requestedSourceId !== undefined) {
    const existingSource = await deps.trustedSources.getSource(requestedSourceId);
    if (existingSource === undefined) {
      return {
        status: 404,
        body: {
          code: 'SOURCE_NOT_FOUND',
          message: `Source "${requestedSourceId}" was not found`,
        },
      };
    }
    manualSourceId = existingSource.id;
  }

  const hashInput = requestedSourceId === undefined
    ? `${text}|${evidenceUrl}`
    : `${manualSourceId}|${text}|${evidenceUrl}`;
  const hash16 = (await sha256Hex(hashInput)).slice(0, 16);
  const eventCandidate: KantoraEvent = parseKantoraEvent({
    id: `evt:manual:live:${hash16}`,
    dataSource: 'live',
    sourceId: manualSourceId,
    deduplicationKey: buildProviderDeduplicationKey('manual_import', `manual-${hash16}`),
    kind: 'unsupported_claim',
    validationOutcome: 'unsupported_claim',
    provenance: 'manual_import',
    asset: {
      symbol: assetSymbol,
    },
    publishedAt: nowIso,
    observedAt: nowIso,
    summary: text.slice(0, 280),
    evidence: {
      kind: 'unverified_claim',
      url: evidenceUrl,
      permalink: evidenceUrl,
      provider: 'manual_import',
      providerEventId: `manual-${hash16}`,
      reason:
        'Manually supplied note without provider verification or finalized on-chain confirmation.',
    },
  });

  const persisted = await deps.ingestionStore.persistEventsWithCursor({
    sourceId: manualSourceId,
    cursor: null,
    events: [eventCandidate],
    completedAt: nowIso,
  });
  const event = persisted.inserted.at(0) ?? persisted.duplicates.at(0) ?? eventCandidate;
  return {
    status: persisted.inserted.length > 0 ? 201 : 200,
    body: {
      event,
      deduplicated: persisted.inserted.length === 0,
      eventUrl: `/events/${encodeURIComponent(event.id)}`,
    },
  };
}
