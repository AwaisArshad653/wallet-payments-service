import type { Currency, DB } from './db.js';

/** The provider's daily settlement report (format made up for this assignment). */
export interface ProviderReport {
  date: string; // YYYY-MM-DD, UTC
  payments: Array<{
    providerReference: string;
    amountMinor: number;
    currency: Currency;
    status: 'succeeded' | 'failed' | string;
  }>;
}

export interface OurRecord {
  topupId: string;
  status: string;
  amountMinor: number;
  currency: Currency;
  succeededAt: string | null;
}

export interface ReconciliationResult {
  date: string;
  summary: {
    ourSuccessfulTopups: number;
    providerSuccessfulPayments: number;
    matched: number;
    missingInOurRecords: number;
    missingAtProvider: number;
    amountMismatches: number;
  };
  /** Provider captured it, we have no successful top-up for it that day. */
  missingInOurRecords: Array<{
    providerReference: string;
    amountMinor: number;
    currency: Currency;
    /** What we know about it, if anything (e.g. still "pending" = lost webhook). */
    ourRecord: OurRecord | null;
  }>;
  /** We credited it that day, the provider's report doesn't have it. */
  missingAtProvider: Array<{ providerReference: string; amountMinor: number; currency: Currency; topupId: string }>;
  amountMismatches: Array<{
    providerReference: string;
    topupId: string;
    ours: { amountMinor: number; currency: Currency };
    provider: { amountMinor: number; currency: Currency };
  }>;
}

interface TopupRow {
  id: string;
  provider_reference: string;
  amount_minor: number;
  currency: Currency;
  status: string;
  succeeded_at: string | null;
}

/**
 * Compares our successful top-ups whose success time falls on `date` (UTC) with the
 * provider's report for that day, matching on providerReference. Amounts compared are
 * gross captured amounts; refunds are a separate report in real life.
 */
export function reconcile(db: DB, date: string, report: ProviderReport): ReconciliationResult {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`date must be YYYY-MM-DD, got ${date}`);
  const start = new Date(`${date}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const ours = db
    .prepare(
      `SELECT id, provider_reference, amount_minor, currency, status, succeeded_at FROM topups
       WHERE status = 'succeeded' AND succeeded_at >= ? AND succeeded_at < ?`,
    )
    .all(start.toISOString(), end.toISOString()) as TopupRow[];
  const oursByRef = new Map(ours.map((t) => [t.provider_reference, t]));

  const providerSucceeded = report.payments.filter((p) => p.status === 'succeeded');
  const providerByRef = new Map(providerSucceeded.map((p) => [p.providerReference, p]));

  const lookupAny = db.prepare(
    `SELECT id, provider_reference, amount_minor, currency, status, succeeded_at FROM topups WHERE provider_reference = ?`,
  );

  const result: ReconciliationResult = {
    date,
    summary: {
      ourSuccessfulTopups: ours.length,
      providerSuccessfulPayments: providerByRef.size,
      matched: 0,
      missingInOurRecords: 0,
      missingAtProvider: 0,
      amountMismatches: 0,
    },
    missingInOurRecords: [],
    missingAtProvider: [],
    amountMismatches: [],
  };

  for (const p of providerByRef.values()) {
    const t = oursByRef.get(p.providerReference);
    if (!t) {
      const any = lookupAny.get(p.providerReference) as TopupRow | undefined;
      result.missingInOurRecords.push({
        providerReference: p.providerReference,
        amountMinor: p.amountMinor,
        currency: p.currency,
        ourRecord: any
          ? {
              topupId: any.id,
              status: any.status,
              amountMinor: any.amount_minor,
              currency: any.currency,
              succeededAt: any.succeeded_at,
            }
          : null,
      });
    } else if (t.amount_minor !== p.amountMinor || t.currency !== p.currency) {
      result.amountMismatches.push({
        providerReference: p.providerReference,
        topupId: t.id,
        ours: { amountMinor: t.amount_minor, currency: t.currency },
        provider: { amountMinor: p.amountMinor, currency: p.currency },
      });
    } else {
      result.summary.matched++;
    }
  }

  for (const t of ours) {
    if (!providerByRef.has(t.provider_reference)) {
      result.missingAtProvider.push({
        providerReference: t.provider_reference,
        amountMinor: t.amount_minor,
        currency: t.currency,
        topupId: t.id,
      });
    }
  }

  result.summary.missingInOurRecords = result.missingInOurRecords.length;
  result.summary.missingAtProvider = result.missingAtProvider.length;
  result.summary.amountMismatches = result.amountMismatches.length;
  return result;
}

export function hasDiscrepancies(r: ReconciliationResult): boolean {
  return r.missingInOurRecords.length + r.missingAtProvider.length + r.amountMismatches.length > 0;
}
