import { randomUUID } from 'node:crypto';
import type { Currency, DB } from './db.js';
import { AppError } from './errors.js';
import { runIdempotent, type IdempotentResult } from './idempotency.js';
import { findWallet } from './ledger.js';
import { asObject, requireAmountMinor, requireCurrency, requireId, requireIdempotencyKey } from './validation.js';

export type TopupStatus = 'pending' | 'succeeded' | 'failed' | 'needs_review';

export interface TopupRow {
  id: string;
  user_id: string;
  amount_minor: number;
  currency: Currency;
  provider_reference: string;
  status: TopupStatus;
  refunded_minor: number;
  succeeded_at: string | null;
  review_reason: string | null;
  created_at: string;
  updated_at: string;
}

export function topupView(t: TopupRow) {
  return {
    id: t.id,
    userId: t.user_id,
    amountMinor: t.amount_minor,
    currency: t.currency,
    providerReference: t.provider_reference,
    status: t.status,
    refundedMinor: t.refunded_minor,
    succeededAt: t.succeeded_at,
    ...(t.review_reason ? { reviewReason: t.review_reason } : {}),
    createdAt: t.created_at,
  };
}

export interface TopupOptions {
  /**
   * Stand-in for "call the provider's create-payment API and get its reference".
   * Injectable so the seed script can use stable references that match the
   * made-up provider report.
   */
  createProviderReference?: () => string;
}

/** POST /topups: create a pending top-up, at most once per Idempotency-Key. */
export function createTopup(
  db: DB,
  idempotencyKey: string | undefined,
  rawBody: unknown,
  opts: TopupOptions = {},
): IdempotentResult {
  const key = requireIdempotencyKey(idempotencyKey);
  const body = asObject(rawBody);
  const userId = requireId(body, 'userId');
  const amountMinor = requireAmountMinor(body);
  const currency = requireCurrency(body);

  return runIdempotent(db, 'POST /topups', key, rawBody, () => {
    const wallet = findWallet(db, userId);
    if (!wallet) throw new AppError(404, 'USER_NOT_FOUND', `User ${userId} not found`, { field: 'userId' });
    if (wallet.currency !== currency) {
      throw new AppError(422, 'CURRENCY_MISMATCH', 'Top-up currency must match the wallet currency', {
        requested: currency,
        walletCurrency: wallet.currency,
      });
    }
    const now = new Date().toISOString();
    const id = `top_${randomUUID()}`;
    const providerReference = opts.createProviderReference?.() ?? `prv_${randomUUID()}`;
    db.prepare(
      `INSERT INTO topups (id, user_id, amount_minor, currency, provider_reference, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(id, userId, amountMinor, currency, providerReference, now, now);
    return { status: 201, body: topupView(getTopupById(db, id)!) };
  });
}

export function getTopupById(db: DB, id: string): TopupRow | undefined {
  return db.prepare(`SELECT * FROM topups WHERE id = ?`).get(id) as TopupRow | undefined;
}

export function getTopupByReference(db: DB, ref: string): TopupRow | undefined {
  return db.prepare(`SELECT * FROM topups WHERE provider_reference = ?`).get(ref) as TopupRow | undefined;
}
