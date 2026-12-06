import {
  readIsoUtcTimestamp, readNonNegativeInteger, readObject, readPositiveBaseUnits, readStableXUserId,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { parseDirectXTokenPost, type DirectXTokenPost } from '../../../../packages/contracts/src/events.mts';
import type { DecisionEvidence, DecisionRead } from '../../../../packages/contracts/src/event-decision-reads.mts';
import { publicQuotes, summarizeSettlement } from './decision-evidence.mts';
import type { SqlQueryExecutor, TransactionalSqlClient } from '../persistence/postgres-stores.mts';
import { lockTradingEvent } from '../persistence/postgres-trader-store.mts';
import { readMarketQuotes, type MarketQuotes, type QuoteProvider, type TradingMarket } from './market-quotes.mts';
import type { SwapIntent, SwapOutcome } from './paid-research-trader.mts';

export interface XPurchaseControls {
  startAt?: string;
  endAt?: string;
  cooldownSeconds?: number;
  purchaseCount?: number;
  cap?: { asset: string; amountBaseUnits: string; scope: 'per_purchase' | 'total' };
}

interface PolicyRow {
  author_id: string;
  version: number;
  enabled: boolean;
  enabled_since: string | Date | null;
  controls: XPurchaseControls;
}

interface DecisionRow {
  id: string;
  author_id: string;
  post: DirectXTokenPost;
  status: 'queued' | 'pending' | 'confirmed' | 'skipped' | 'research';
  policy_version: number | null;
  reason: string | null;
  intent: SwapIntent | null;
  confirmed_at: string | Date | null;
  quotes: MarketQuotes | null;
  receipt: DecisionEvidence['swapReceipt'] | null;
}

export function parseXPurchasePolicy(input: unknown) {
  const raw = readObject(input, 'X purchase policy');
  if (typeof raw.enabled !== 'boolean') throw new TypeError('An explicit enabled flag is required');
  const controls: XPurchaseControls = {};
  if (raw.startAt !== undefined) controls.startAt = readIsoUtcTimestamp(raw.startAt, 'startAt');
  if (raw.endAt !== undefined) controls.endAt = readIsoUtcTimestamp(raw.endAt, 'endAt');
  if (controls.startAt !== undefined && controls.endAt !== undefined
    && Date.parse(controls.startAt) >= Date.parse(controls.endAt)) throw new TypeError('The active window is empty');
  if (raw.cooldownSeconds !== undefined) controls.cooldownSeconds = readNonNegativeInteger(raw.cooldownSeconds, 'cooldownSeconds');
  if (raw.purchaseCount !== undefined) controls.purchaseCount = readNonNegativeInteger(raw.purchaseCount, 'purchaseCount');
  if (raw.cap !== undefined) {
    const cap = readObject(raw.cap, 'cap');
    if (typeof cap.asset !== 'string' || !/^0\.0\.[1-9]\d*$/.test(cap.asset)
      || (cap.scope !== 'per_purchase' && cap.scope !== 'total')) throw new TypeError('Invalid X purchase cap');
    controls.cap = { asset: cap.asset, scope: cap.scope, amountBaseUnits: readPositiveBaseUnits(cap.amountBaseUnits, 'cap.amountBaseUnits') };
  }
  return { enabled: raw.enabled, controls };
}

export function checkXPurchase(
  policy: PolicyRow | undefined,
  post: DirectXTokenPost,
  usage: readonly Pick<DecisionRow, 'status' | 'intent' | 'confirmed_at'>[],
  amount: bigint,
  asset: string,
  assetAddress: string,
  now: Date,
): string | undefined {
  const instant = now.getTime();
  if (!hasXPermission(policy, post, now)) return 'X_PERMISSION_REQUIRED';
  const publishedAt = Date.parse(post.publishedAt);
  const { startAt, endAt, cooldownSeconds, purchaseCount, cap } = policy.controls;
  if ((startAt !== undefined && (instant < Date.parse(startAt) || publishedAt < Date.parse(startAt)))
    || (endAt !== undefined && instant >= Date.parse(endAt))) return 'X_WINDOW_CLOSED';
  if (purchaseCount !== undefined && usage.length >= purchaseCount) return 'X_PURCHASE_COUNT_EXHAUSTED';
  if (cooldownSeconds !== undefined && cooldownSeconds > 0 && usage.some(({ status, confirmed_at }) =>
    status === 'pending' || (confirmed_at !== null && instant < new Date(confirmed_at).getTime() + cooldownSeconds * 1000)
  )) return 'X_COOLDOWN_ACTIVE';
  if (cap !== undefined) {
    if (cap.asset !== asset) return 'X_CAP_ASSET_MISMATCH';
    const used = cap.scope === 'total' ? usage.reduce((sum, item) =>
      item.intent?.quote.route.input.address === assetAddress ? sum + BigInt(item.intent.quote.amountInBaseUnits) : sum, 0n) : 0n;
    if (used + amount > BigInt(cap.amountBaseUnits)) return 'X_MONETARY_CAP_EXCEEDED';
  }
  return undefined;
}

function hasXPermission(
  policy: PolicyRow | undefined,
  post: DirectXTokenPost,
  now: Date,
): policy is PolicyRow & { enabled: true; enabled_since: string | Date } {
  const publishedAt = Date.parse(post.publishedAt);
  return post.dataSource === 'live' && policy?.enabled === true && policy.author_id === post.authorId
    && policy.enabled_since !== null && publishedAt >= new Date(policy.enabled_since).getTime()
    && publishedAt <= now.getTime();
}

export class DirectXStore {
  readonly #db: TransactionalSqlClient;

  constructor(db: TransactionalSqlClient) { this.#db = db; }

  async putPolicy(authorInput: string, input: unknown, now: Date): Promise<PolicyRow | undefined> {
    const author = readStableXUserId(authorInput, 'author ID');
    const { enabled, controls } = parseXPurchasePolicy(input);
    const { rows } = await this.#db.query<PolicyRow>(
      `INSERT INTO direct_x_policies (author_id, version, enabled, enabled_since, controls)
       SELECT $1, 1, $2, CASE WHEN $2 THEN $3::timestamptz ELSE NULL END, $4::jsonb
       WHERE EXISTS (
         SELECT 1 FROM trusted_sources WHERE data_source = 'live' AND kind = 'x_profile' AND payload->>'xUserId' = $1
       )
       ON CONFLICT (author_id) DO UPDATE SET version = direct_x_policies.version + 1,
         enabled = EXCLUDED.enabled,
         enabled_since = CASE WHEN direct_x_policies.enabled AND EXCLUDED.enabled
           THEN direct_x_policies.enabled_since ELSE EXCLUDED.enabled_since END,
         controls = EXCLUDED.controls
       RETURNING *`,
      [author, enabled, now.toISOString(), JSON.stringify(controls)],
    );
    return rows.at(0);
  }

  async getPolicy(authorInput: string): Promise<PolicyRow | undefined> {
    const author = readStableXUserId(authorInput, 'author ID');
    const { rows } = await this.#db.query<PolicyRow>(
      'SELECT * FROM direct_x_policies WHERE author_id = $1',
      [author],
    );
    return rows.at(0);
  }

  async list(allowNew: boolean): Promise<readonly DecisionRow[]> {
    const { rows } = await this.#db.query<DecisionRow>(
      `SELECT * FROM direct_x_decisions
       WHERE status = 'pending' OR ($1 AND status = 'queued')
       ORDER BY status DESC, observed_at, id LIMIT 12`, [allowNew],
    );
    return rows;
  }

  async #policy(tx: SqlQueryExecutor, author: string): Promise<PolicyRow | undefined> {
    const { rows } = await tx.query<PolicyRow>(
      'SELECT * FROM direct_x_policies WHERE author_id = $1 FOR UPDATE', [author],
    );
    return rows.at(0);
  }

  async #usage(tx: SqlQueryExecutor, author: string, id: string) {
    const { rows } = await tx.query<DecisionRow>(
      `SELECT * FROM direct_x_decisions WHERE author_id = $1 AND id <> $2 AND status IN ('pending', 'confirmed')`,
      [author, id],
    );
    return rows;
  }

  async referWithoutPermission(row: DecisionRow, post: DirectXTokenPost, at: Date): Promise<boolean> {
    return this.#db.withTransaction(async (tx) => {
      const policy = await this.#policy(tx, row.author_id);
      if (hasXPermission(policy, post, at)) return false;
      await tx.query(
        `UPDATE direct_x_decisions SET status = 'research', reason = 'X_PERMISSION_REQUIRED', policy_version = $2
         WHERE id = $1 AND status = 'queued'`, [row.id, policy?.version ?? null],
      );
      return true;
    });
  }

  async claim(row: DecisionRow, intent: SwapIntent, snapshots: MarketQuotes, asset: string, at: Date): Promise<number | undefined> {
    return this.#db.withTransaction(async (tx) => {
      const post = parseDirectXTokenPost(row.post);
      const eventId = `evt:x:live:${post.postId}`;
      await lockTradingEvent(tx, eventId);
      const { rows: paid } = await tx.query(
        "SELECT id FROM trader_decisions WHERE event_id = $1 AND data_source = 'live' AND research_started", [eventId],
      );
      if (paid.length > 0) {
        await tx.query(
          `UPDATE direct_x_decisions SET status = 'skipped', reason = 'X_RESEARCH_ALREADY_STARTED'
           WHERE id = $1 AND status = 'queued'`, [row.id],
        );
        return undefined;
      }
      const policy = await this.#policy(tx, row.author_id);
      const used = await this.#usage(tx, row.author_id, row.id);
      const reason = checkXPurchase(policy, post, used, BigInt(intent.quote.amountInBaseUnits), asset,
        intent.quote.route.input.address, at);
      if (policy === undefined || reason !== undefined) {
        await tx.query(
          "UPDATE direct_x_decisions SET status = $2, reason = $3, policy_version = $4 WHERE id = $1 AND status = 'queued'",
          [row.id, reason === 'X_PERMISSION_REQUIRED' ? 'research' : 'skipped', reason ?? 'X_PERMISSION_REQUIRED', policy?.version ?? null],
        );
        return undefined;
      }
      const { rows } = await tx.query(
        `UPDATE direct_x_decisions SET status = 'pending', intent = $2::jsonb, quotes = $3::jsonb, policy_version = $4
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [row.id, JSON.stringify(intent), JSON.stringify(snapshots), policy.version],
      );
      return rows.length === 0 ? undefined : policy.version;
    });
  }

  async canSign(tx: SqlQueryExecutor, row: DecisionRow, intent: SwapIntent, version: number, asset: string, at: Date) {
    const policy = await this.#policy(tx, row.author_id);
    if (policy?.version !== version) return false;
    const usage = await this.#usage(tx, row.author_id, row.id);
    return checkXPurchase(policy, row.post, usage, BigInt(intent.quote.amountInBaseUnits), asset,
      intent.quote.route.input.address, at) === undefined;
  }

  async skip(id: string, reason: string): Promise<void> {
    await this.#db.query("UPDATE direct_x_decisions SET status = 'skipped', reason = $2 WHERE id = $1 AND status = 'queued'", [id, reason]);
  }

  async finish(id: string, outcome: SwapOutcome): Promise<void> {
    if (outcome.status === 'UNKNOWN') return;
    const receipt = outcome.status === 'CONFIRMED' ? outcome.receipt : undefined;
    if (outcome.status === 'CONFIRMED' && receipt?.settledAt === undefined) return;
    await this.#db.query(
      `UPDATE direct_x_decisions SET status = $2, reason = $3, receipt = $4::jsonb, confirmed_at = $5::timestamptz
       WHERE id = $1 AND status = 'pending'`,
      [id, receipt === undefined ? 'skipped' : 'confirmed', outcome.status === 'FAILED' ? outcome.reason ?? 'SWAP_FAILED' : null,
        receipt === undefined ? null : JSON.stringify(receipt), receipt?.settledAt ?? null],
    );
  }

  async published(id?: string): Promise<readonly DecisionRead[]> {
    const { rows } = await this.#db.query<DecisionRow>(
      `SELECT * FROM direct_x_decisions WHERE status <> 'queued' AND ($1::text IS NULL OR id = $1)
       ORDER BY observed_at DESC, id LIMIT 100`, [id ?? null],
    );
    return rows.map(({ id: key, post, status, reason, policy_version, intent, receipt }) => {
      const base = { id: key, eventId: `evt:x:live:${post.postId}`, dataSource: 'live' } as const;
      const policy = { ...base, ruleVersion: `direct-x-v1.${String(policy_version ?? 0)}` };
      if (status === 'confirmed') {
        return {
          ...policy, status: 'CONFIRMED', action: intent?.action ?? 'EXECUTE',
          ...(receipt == null ? {} : { settlement: summarizeSettlement(receipt) }),
        };
      }
      if (status === 'pending') return { ...base, status: 'PENDING' };
      if (status === 'research') return { ...policy, status: 'RESEARCH', action: 'RESEARCH', reason: { code: reason ?? 'X_PERMISSION_REQUIRED' } };
      return { ...policy, status: 'SKIPPED', action: 'SKIP', reason: { code: reason ?? 'X_CHECK_FAILED' } };
    });
  }

  async evidence(id: string): Promise<DecisionEvidence | undefined> {
    const { rows } = await this.#db.query<DecisionRow>(
      "SELECT * FROM direct_x_decisions WHERE id = $1 AND status <> 'queued'", [id],
    );
    const row = rows.at(0);
    if (row === undefined) return undefined;
    return {
      source: { eventId: `evt:x:live:${row.post.postId}`, url: row.post.permalink },
      baseline: { action: 'SKIP', reason: 'X_AUTHORIZATION_REQUIRED', amountInBaseUnits: row.intent?.quote.amountInBaseUnits ?? '0' },
      ...(row.quotes === null ? {} : { finalQuotes: publicQuotes(row.quotes) }),
      budgetStatus: row.status === 'confirmed' ? 'RESERVED' : row.status === 'pending' ? 'CHECKED' : 'UNASSESSED',
      publicationPermission: false,
      swapReceipt: row.receipt ?? undefined,
    };
  }
}

export async function runDirectXCycle(options: {
  store: DirectXStore;
  quotes: QuoteProvider;
  market: TradingMarket;
  amountInBaseUnits: string;
  inputTokenId: string;
  outputTokenId: string;
  maxQuoteAgeMs: number;
  maxReferenceShortfallBps: number;
  maxSlippageBps: number;
  swapTtlMs: number;
  allocate: () => string;
  capacity: () => Promise<bigint>;
  submit: (intent: SwapIntent, recheck: (tx: SqlQueryExecutor) => Promise<boolean>) => Promise<SwapOutcome>;
  lookup: (intent: SwapIntent, recheck: (tx: SqlQueryExecutor) => Promise<boolean>) => Promise<SwapOutcome>;
  paused: () => boolean;
  now: () => Date;
}) {
  for (const row of await options.store.list(!options.paused())) {
    try {
      if (row.intent !== null) {
        const intent = row.intent;
        const version = row.policy_version;
        if (version === null) continue;
        await options.store.finish(row.id, await options.lookup(intent, (tx) =>
          options.store.canSign(tx, row, intent, version, options.inputTokenId, options.now())));
        continue;
      }
      const post = parseDirectXTokenPost(row.post);
      if (await options.store.referWithoutPermission(row, post, options.now())) continue;
      const { market } = options;
      if (market.direction !== 'BUY' || post.candidateToken.network !== market.saucerSwap.network
        || ![options.outputTokenId, market.saucerSwap.output.address].includes(post.candidateToken.address.toLowerCase())) {
        await options.store.skip(row.id, 'X_MARKET_UNAVAILABLE');
        continue;
      }
      const requested = BigInt(options.amountInBaseUnits);
      const capacity = await options.capacity();
      const amount = capacity < requested ? capacity : requested;
      if (amount <= 0n) {
        await options.store.skip(row.id, 'INSUFFICIENT_TRADE_BUDGET');
        continue;
      }
      const marketQuote = await readMarketQuotes(options.quotes, market, amount, options.now,
        options.maxQuoteAgeMs, options.maxReferenceShortfallBps);
      if (!marketQuote.ok) {
        await options.store.skip(row.id, marketQuote.reason);
        continue;
      }
      const instant = options.now();
      const minimum = BigInt(marketQuote.quotes.saucerSwap.amountOutBaseUnits)
        * BigInt(10_000 - options.maxSlippageBps) / 10_000n;
      if (minimum <= 0n || marketQuote.validUntilMs <= instant.getTime()) {
        await options.store.skip(row.id, 'X_QUOTE_BOUNDS_FAILED');
        continue;
      }
      const intent: SwapIntent = {
        decisionId: row.id, transactionId: options.allocate(), quote: marketQuote.quotes.saucerSwap,
        deadline: new Date(Math.min(marketQuote.validUntilMs, instant.getTime() + options.swapTtlMs)).toISOString(),
        minimumOutBaseUnits: String(minimum), action: amount < requested ? 'RESIZE' : 'EXECUTE',
      };
      const version = await options.store.claim(row, intent, marketQuote.quotes, options.inputTokenId, instant);
      if (version === undefined) continue;
      await options.store.finish(row.id, await options.submit(intent, (tx) =>
        options.store.canSign(tx, row, intent, version, options.inputTokenId, options.now())));
    } catch {
      // Pending claims stay pending across provider and database errors.
    }
  }
}
