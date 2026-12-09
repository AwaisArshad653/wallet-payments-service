import { createHmac, timingSafeEqual } from 'node:crypto';
import { CURRENCIES, providerClearingAccountId, writeTransaction, type Currency, type DB } from './db.js';
import { AppError } from './errors.js';
import { balanceOf, findWallet, postEntry } from './ledger.js';
import { getTopupByReference, type TopupRow } from './topups.js';

// ---------------------------------------------------------------------------
// Provider contract (made up for this assignment)
//
//   POST /webhooks/provider
//   X-Provider-Signature: <hex HMAC-SHA256(secret, raw request body)>
//   {
//     "eventId": "evt_123",                      // unique per event, used for dedupe
//     "type": "payment.succeeded" | "payment.failed" | "payment.refunded",
//     "providerReference": "prv_...",            // the reference we got at top-up creation
//     "amountMinor": 5000,                       // captured amount, or THIS refund's amount
//     "currency": "USD",
//     "refundId": "rfd_1",                       // required for payment.refunded
//     "occurredAt": "2026-12-08T10:00:00Z"
//   }
// ---------------------------------------------------------------------------

export const SIGNATURE_HEADER = 'x-provider-signature';

export type ProviderEventType = 'payment.succeeded' | 'payment.failed' | 'payment.refunded';

export interface ProviderEvent {
  eventId: string;
  type: ProviderEventType;
  providerReference: string;
  amountMinor: number;
  currency: Currency;
  refundId?: string;
  occurredAt: string;
}

export function sign(secret: string, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** Constant-time comparison of the HMAC of the exact bytes we received. */
export function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header)) return false;
  const expected = Buffer.from(sign(secret, rawBody), 'hex');
  const given = Buffer.from(header, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const EVENT_TYPES: readonly ProviderEventType[] = ['payment.succeeded', 'payment.failed', 'payment.refunded'];

export function parseEvent(rawBody: Buffer): ProviderEvent {
  let data: unknown;
  try {
    data = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Body is not valid JSON');
  }
  const e = data as Record<string, unknown>;
  const bad = (field: string): never => {
    throw new AppError(400, 'VALIDATION_ERROR', `Invalid or missing ${field}`, { field });
  };
  if (typeof e !== 'object' || e === null) bad('body');
  if (typeof e.eventId !== 'string' || !e.eventId) bad('eventId');
  if (typeof e.type !== 'string' || !EVENT_TYPES.includes(e.type as ProviderEventType)) bad('type');
  if (typeof e.providerReference !== 'string' || !e.providerReference) bad('providerReference');
  if (typeof e.amountMinor !== 'number' || !Number.isSafeInteger(e.amountMinor) || e.amountMinor <= 0) bad('amountMinor');
  if (typeof e.currency !== 'string' || !(CURRENCIES as readonly string[]).includes(e.currency)) bad('currency');
  if (e.type === 'payment.refunded' && (typeof e.refundId !== 'string' || !e.refundId)) bad('refundId');
  const occurredAt =
    typeof e.occurredAt === 'string' && !Number.isNaN(Date.parse(e.occurredAt))
      ? new Date(e.occurredAt).toISOString()
      : new Date().toISOString();
  return {
    eventId: e.eventId as string,
    type: e.type as ProviderEventType,
    providerReference: e.providerReference as string,
    amountMinor: e.amountMinor as number,
    currency: e.currency as Currency,
    ...(e.type === 'payment.refunded' ? { refundId: e.refundId as string } : {}),
    occurredAt,
  };
}

/** Stores the event in the inbox. Returns false if this eventId was already received. */
export function recordEvent(db: DB, event: ProviderEvent): boolean {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO provider_events (event_id, type, provider_reference, payload, received_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(event.eventId, event.type, event.providerReference, JSON.stringify(event), new Date().toISOString());
  return info.changes === 1;
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

interface PendingEventRow {
  event_id: string;
  payload: string;
}

/**
 * Applies every unprocessed event for one provider reference, in one write transaction.
 *
 * Out-of-order delivery is handled by not trusting arrival order at all: each pass
 * applies outcome events (succeeded / failed) first, then refunds. A refund for a top-up
 * that has not been credited yet stays in the inbox (processed_at NULL) and is applied
 * on the pass triggered by the "succeeded" event. Whatever order the events arrive in,
 * the final ledger is the same.
 *
 * Exactly-once crediting: the status check below, plus UNIQUE(kind, reference) on the
 * ledger (reference = top-up id / refund id), plus the write lock. Even two different
 * "succeeded" events for the same payment produce one credit.
 */
export function processReference(db: DB, providerReference: string): void {
  writeTransaction(db, () => {
    const pending = db
      .prepare(
        `SELECT event_id, payload FROM provider_events
         WHERE provider_reference = ? AND processed_at IS NULL
         ORDER BY received_at, event_id`,
      )
      .all(providerReference) as PendingEventRow[];
    if (pending.length === 0) return;

    const topup = getTopupByReference(db, providerReference);
    const markEvent = db.prepare(`UPDATE provider_events SET processed_at = ?, outcome = ? WHERE event_id = ?`);
    const noteEvent = db.prepare(`UPDATE provider_events SET outcome = ? WHERE event_id = ?`);
    const now = () => new Date().toISOString();

    if (!topup) {
      // Not ours (or not created yet). Keep it; reconciliation will surface it.
      for (const p of pending) noteEvent.run('unmatched_reference', p.event_id);
      return;
    }

    const events = pending.map((p) => JSON.parse(p.payload) as ProviderEvent);
    const outcomes = events.filter((e) => e.type !== 'payment.refunded');
    const refunds = events.filter((e) => e.type === 'payment.refunded');

    for (const e of outcomes) {
      markEvent.run(now(), applyOutcome(db, topup.id, e), e.eventId);
    }
    for (const e of refunds) {
      const outcome = applyRefund(db, topup.id, e);
      if (outcome === 'deferred_until_succeeded') noteEvent.run(outcome, e.eventId);
      else markEvent.run(now(), outcome, e.eventId);
    }
  });
}

function reload(db: DB, topupId: string): TopupRow {
  return db.prepare(`SELECT * FROM topups WHERE id = ?`).get(topupId) as TopupRow;
}

function setStatus(db: DB, topupId: string, status: string, extra: { succeededAt?: string; reason?: string } = {}) {
  db.prepare(
    `UPDATE topups SET status = ?, succeeded_at = COALESCE(?, succeeded_at), review_reason = COALESCE(?, review_reason),
            updated_at = ? WHERE id = ?`,
  ).run(status, extra.succeededAt ?? null, extra.reason ?? null, new Date().toISOString(), topupId);
}

function applyOutcome(db: DB, topupId: string, e: ProviderEvent): string {
  const topup = reload(db, topupId);

  if (e.type === 'payment.failed') {
    if (topup.status !== 'pending') return `ignored_failed_when_${topup.status}`;
    setStatus(db, topup.id, 'failed');
    return 'applied_failed';
  }

  // payment.succeeded
  if (topup.status === 'succeeded') return 'ignored_already_succeeded';
  if (topup.status === 'needs_review') return 'ignored_needs_review';
  if (e.amountMinor !== topup.amount_minor || e.currency !== topup.currency) {
    // Never credit an amount we did not ask for. A human decides; reconciliation lists it.
    setStatus(db, topup.id, 'needs_review', {
      reason: `provider reported ${e.amountMinor} ${e.currency}, expected ${topup.amount_minor} ${topup.currency}`,
    });
    return 'amount_mismatch_needs_review';
  }
  // A "failed" followed by "succeeded" is accepted: the provider is the source of truth
  // for whether money was captured, and the money is in our provider account.
  const wallet = findWallet(db, topup.user_id)!;
  postEntry(db, {
    debitAccountId: providerClearingAccountId(topup.currency),
    creditAccountId: wallet.id,
    amountMinor: topup.amount_minor,
    currency: topup.currency,
    kind: 'topup',
    reference: topup.id,
  });
  setStatus(db, topup.id, 'succeeded', { succeededAt: e.occurredAt });
  return topup.status === 'failed' ? 'applied_succeeded_after_failed' : 'applied_succeeded';
}

/**
 * Partial (or full) refund: the provider has ALREADY returned this money to the payer,
 * so we must record it even if the user has spent the funds. We debit the wallet for the
 * full refund amount, which can take the balance below zero. A negative balance is a debt
 * the user owes us: transfers out are blocked (balance < amount) and the next top-up
 * pays it off first. See README "Refund after the money was spent".
 */
function applyRefund(db: DB, topupId: string, e: ProviderEvent): string {
  const topup = reload(db, topupId);
  if (topup.status === 'pending' || topup.status === 'failed') return 'deferred_until_succeeded';
  if (topup.status === 'needs_review') return 'ignored_needs_review';
  if (e.currency !== topup.currency) return 'rejected_currency_mismatch';
  if (topup.refunded_minor + e.amountMinor > topup.amount_minor) return 'rejected_exceeds_captured_amount';

  const reference = `${topup.id}:${e.refundId}`;
  const already = db.prepare(`SELECT 1 FROM ledger_entries WHERE kind = 'refund' AND reference = ?`).get(reference);
  if (already) return 'ignored_duplicate_refund';

  const wallet = findWallet(db, topup.user_id)!;
  postEntry(db, {
    debitAccountId: wallet.id,
    creditAccountId: providerClearingAccountId(topup.currency),
    amountMinor: e.amountMinor,
    currency: topup.currency,
    kind: 'refund',
    reference,
  });
  db.prepare(`UPDATE topups SET refunded_minor = refunded_minor + ?, updated_at = ? WHERE id = ?`).run(
    e.amountMinor,
    new Date().toISOString(),
    topup.id,
  );
  return balanceOf(db, wallet.id) < 0 ? 'applied_refund_wallet_negative' : 'applied_refund';
}

/**
 * Processes inbox events off the request path, so the webhook can answer immediately.
 * The inbox is durable: if the process dies after acking, `processAllPending` (run at
 * start-up and on an interval) picks the events up again.
 */
export class EventProcessor {
  private queue = new Set<string>();
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly db: DB) {}

  schedule(providerReference: string): void {
    this.queue.add(providerReference);
    if (!this.running) this.running = new Promise<void>((resolve) => setImmediate(() => this.run(resolve)));
  }

  private run(done: () => void): void {
    try {
      while (this.queue.size > 0) {
        const [ref] = this.queue;
        this.queue.delete(ref!);
        try {
          processReference(this.db, ref!);
        } catch (err) {
          // Left in the inbox; the periodic sweep retries it.
          console.error(`[webhooks] processing ${ref} failed`, err);
        }
      }
    } finally {
      this.running = null;
      done();
    }
  }

  /** Resolves when everything scheduled so far has been processed. */
  async drain(): Promise<void> {
    while (this.running) await this.running;
  }

  processAllPending(): void {
    const refs = this.db
      .prepare(`SELECT DISTINCT provider_reference AS ref FROM provider_events WHERE processed_at IS NULL`)
      .all() as { ref: string }[];
    for (const { ref } of refs) this.schedule(ref);
  }

  start(intervalMs = 30_000): void {
    this.processAllPending();
    this.timer = setInterval(() => this.processAllPending(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
