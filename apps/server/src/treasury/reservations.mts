export interface TreasuryIntent {
  network: string;
  payer: string;
  payee: string;
  operation: 'RESEARCH_PURCHASE' | 'SWAP' | 'TOP_UP';
  asset: string;
  amount: bigint;
  feeAsset: string;
  expectedFee: bigint;
  idempotencyKey: string;
  purchaseSlotScope?: string;
}

interface ReservationRecord {
  intent: Readonly<TreasuryIntent>;
  reservedAt: string;
}

export type TreasuryReservation = ReservationRecord & (
  | { status: 'RESERVED' }
  | { status: 'PENDING'; transactionId: string }
  | {
      status: 'CONFIRMED';
      transactionId: string;
      settledAt: string;
      actualAmount: bigint;
      actualFee: bigint;
    }
  | { status: 'FAILED'; transactionId: string | null; settledAt: string; actualFee: bigint }
);

interface AssetBudget {
  confirmedBalance: bigint;
  feeReserve: bigint;
  perActionLimit: bigint;
  dailyLimit: bigint;
}

export interface TreasurySnapshot {
  network: string;
  payer: string;
  assets: ReadonlyMap<string, AssetBudget>;
  purchaseSlotLimits: ReadonlyMap<string, number>;
  reservations: readonly TreasuryReservation[];
}

export type ReservationResult =
  | { status: 'CREATED' | 'EXISTING'; reservation: TreasuryReservation }
  | {
      status: 'REJECTED';
      reason: 'PAYER_SCOPE_MISMATCH' | 'IDEMPOTENCY_CONFLICT' | 'PURCHASE_SLOT_LIMIT';
    }
  | {
      status: 'REJECTED';
      reason: 'ASSET_BUDGET_MISSING' | 'INSUFFICIENT_FUNDS' | 'ACTION_LIMIT' | 'DAILY_LIMIT';
      asset: string;
    };

function isMatchingIntent(existing: TreasuryIntent, requested: TreasuryIntent): boolean {
  return existing.payee === requested.payee
    && existing.asset === requested.asset
    && existing.amount === requested.amount
    && existing.feeAsset === requested.feeAsset
    && existing.expectedFee === requested.expectedFee
    && existing.purchaseSlotScope === requested.purchaseSlotScope;
}

function debitForAsset(
  asset: string,
  intent: TreasuryIntent,
  amount: bigint,
  fee: bigint,
): bigint {
  return (asset === intent.asset ? amount : 0n) + (asset === intent.feeAsset ? fee : 0n);
}

function utcDay(timestamp: string): string {
  return timestamp.slice(0, timestamp.indexOf('T'));
}

export function reserveIntent(
  snapshot: TreasurySnapshot,
  intent: TreasuryIntent,
  now: Date,
): ReservationResult {
  if (intent.amount <= 0n || intent.expectedFee < 0n) {
    throw new RangeError('The intent amount must be positive and the expected fee nonnegative');
  }
  if ([intent.network, intent.payer, intent.payee, intent.asset, intent.feeAsset, intent.idempotencyKey]
    .some((value) => value.trim().length === 0)) {
    throw new TypeError('An intent requires network, payer, payee, assets and an idempotency key');
  }
  if (snapshot.network !== intent.network || snapshot.payer !== intent.payer) {
    return { status: 'REJECTED', reason: 'PAYER_SCOPE_MISMATCH' };
  }

  const reservations = snapshot.reservations.filter(
    ({ intent: existing }) => existing.network === intent.network && existing.payer === intent.payer,
  );
  const existing = reservations.find(({ intent: recorded }) =>
    recorded.operation === intent.operation && recorded.idempotencyKey === intent.idempotencyKey,
  );
  if (existing) {
    return isMatchingIntent(existing.intent, intent)
      ? { status: 'EXISTING', reservation: existing }
      : { status: 'REJECTED', reason: 'IDEMPOTENCY_CONFLICT' };
  }

  const reservedAt = now.toISOString();
  const today = utcDay(reservedAt);
  const assets = new Set([intent.asset, intent.feeAsset]);
  for (const asset of assets) {
    const requested = debitForAsset(asset, intent, intent.amount, intent.expectedFee);
    if (requested === 0n) {
      continue;
    }
    const budget = snapshot.assets.get(asset);
    if (!budget) {
      return { status: 'REJECTED', reason: 'ASSET_BUDGET_MISSING', asset };
    }
    const { confirmedBalance, feeReserve, perActionLimit, dailyLimit } = budget;
    if (confirmedBalance < 0n || feeReserve < 0n || perActionLimit < 0n || dailyLimit < 0n) {
      throw new RangeError('Treasury budget amounts must be nonnegative');
    }
    if (requested > perActionLimit) {
      return { status: 'REJECTED', reason: 'ACTION_LIMIT', asset };
    }

    let held = 0n;
    let settledToday = 0n;
    for (const reservation of reservations) {
      const recorded = reservation.intent;
      switch (reservation.status) {
        case 'RESERVED':
        case 'PENDING':
          held += debitForAsset(asset, recorded, recorded.amount, recorded.expectedFee);
          break;
        case 'CONFIRMED':
        case 'FAILED':
          if (utcDay(reservation.settledAt) === today) {
            const amount = reservation.status === 'CONFIRMED' ? reservation.actualAmount : 0n;
            settledToday += debitForAsset(asset, recorded, amount, reservation.actualFee);
          }
          break;
      }
    }

    if (requested > confirmedBalance - feeReserve - held) {
      return { status: 'REJECTED', reason: 'INSUFFICIENT_FUNDS', asset };
    }
    if (held + settledToday + requested > dailyLimit) {
      return { status: 'REJECTED', reason: 'DAILY_LIMIT', asset };
    }
  }

  if (intent.purchaseSlotScope !== undefined) {
    const limit = snapshot.purchaseSlotLimits.get(intent.purchaseSlotScope);
    const usedSlots = reservations.filter(({ intent: recorded, status }) =>
      recorded.purchaseSlotScope === intent.purchaseSlotScope && status !== 'FAILED',
    ).length;
    if (limit === undefined || !Number.isSafeInteger(limit) || usedSlots >= limit) {
      return { status: 'REJECTED', reason: 'PURCHASE_SLOT_LIMIT' };
    }
  }

  return { status: 'CREATED', reservation: { intent: { ...intent }, reservedAt, status: 'RESERVED' } };
}

export type SigningResult =
  | { status: 'STAGED'; reservation: TreasuryReservation & { status: 'PENDING' } }
  | { status: 'PAUSED' | 'NOT_RESERVED' };

export function stageSigning(
  reservation: TreasuryReservation,
  operatorPaused: boolean,
  transactionId: string,
): SigningResult {
  if (reservation.status !== 'RESERVED') {
    return { status: 'NOT_RESERVED' };
  }
  if (operatorPaused) {
    return { status: 'PAUSED' };
  }
  if (transactionId.trim().length === 0) {
    throw new TypeError('A recoverable transaction ID is required before signing');
  }

  return { status: 'STAGED', reservation: { ...reservation, status: 'PENDING', transactionId } };
}

export type SettlementOutcome =
  | { status: 'UNKNOWN' }
  | { status: 'CONFIRMED'; transactionId: string; settledAt: Date; actualAmount: bigint; actualFee: bigint }
  | { status: 'FAILED'; transactionId: string | null; settledAt: Date; actualFee: bigint };

export function reconcileReservation(
  reservation: TreasuryReservation,
  outcome: SettlementOutcome,
): TreasuryReservation {
  if (reservation.status === 'CONFIRMED' || reservation.status === 'FAILED' || outcome.status === 'UNKNOWN') {
    return reservation;
  }
  if (outcome.actualFee < 0n) {
    throw new RangeError('The actual fee must be nonnegative');
  }
  const transactionId = reservation.status === 'PENDING' ? reservation.transactionId : null;
  if (outcome.transactionId !== transactionId) {
    throw new TypeError('The outcome must refer to the reserved transaction ID');
  }

  const settledAt = outcome.settledAt.toISOString();
  if (outcome.status === 'CONFIRMED') {
    if (reservation.status !== 'PENDING' || outcome.actualAmount < 0n) {
      throw new TypeError('Confirmation requires a staged transaction and a nonnegative amount');
    }
    return {
      ...reservation,
      status: 'CONFIRMED',
      settledAt,
      actualAmount: outcome.actualAmount,
      actualFee: outcome.actualFee,
    };
  }

  if (transactionId === null && outcome.actualFee !== 0n) {
    throw new TypeError('A fee requires a staged transaction');
  }
  return { ...reservation, status: 'FAILED', transactionId, settledAt, actualFee: outcome.actualFee };
}
