import { describe, expect, it } from 'vitest';
import { hasDiscrepancies, reconcile, type ProviderReport } from '../src/reconciliation.js';
import { makeTestApp } from './helpers.js';

describe('daily reconciliation', () => {
  async function setup() {
    let nextRef = '';
    const t = makeTestApp({ topupOptions: { createProviderReference: () => nextRef } });
    const usd = await t.createUser('USD');
    const ngn = await t.createUser('NGN');

    async function topup(userId: string, amountMinor: number, currency: 'USD' | 'NGN', ref: string, succeededAt?: string) {
      nextRef = ref;
      await t.createTopup(userId, amountMinor, currency);
      if (succeededAt) {
        await t.sendWebhook({ eventId: `evt_${ref}`, type: 'payment.succeeded', providerReference: ref, amountMinor, currency, occurredAt: succeededAt }).expect(200);
        await t.processor.drain();
      }
    }

    await topup(usd, 5_000, 'USD', 'prv_match', '2026-12-08T09:00:00Z');
    await topup(ngn, 250_000, 'NGN', 'prv_amount', '2026-12-08T10:00:00Z');
    await topup(usd, 2_500, 'USD', 'prv_ours_only', '2026-12-08T23:59:59Z');
    await topup(ngn, 100_000, 'NGN', 'prv_lost_webhook'); // still pending on our side
    await topup(usd, 700, 'USD', 'prv_next_day', '2026-12-09T00:00:00Z'); // belongs to the 9th
    return t;
  }

  const report: ProviderReport = {
    date: '2026-12-08',
    payments: [
      { providerReference: 'prv_match', amountMinor: 5_000, currency: 'USD', status: 'succeeded' },
      { providerReference: 'prv_amount', amountMinor: 200_000, currency: 'NGN', status: 'succeeded' },
      { providerReference: 'prv_lost_webhook', amountMinor: 100_000, currency: 'NGN', status: 'succeeded' },
      { providerReference: 'prv_unknown', amountMinor: 7_500, currency: 'USD', status: 'succeeded' },
      { providerReference: 'prv_failed', amountMinor: 1_000, currency: 'USD', status: 'failed' },
    ],
  };

  it('lists provider-only payments, our-only payments and amount mismatches', async () => {
    const t = await setup();
    const r = reconcile(t.db, '2026-12-08', report);

    expect(r.summary).toEqual({
      ourSuccessfulTopups: 3,
      providerSuccessfulPayments: 4,
      matched: 1,
      missingInOurRecords: 2,
      missingAtProvider: 1,
      amountMismatches: 1,
    });

    expect(r.missingInOurRecords).toEqual([
      expect.objectContaining({ providerReference: 'prv_lost_webhook', amountMinor: 100_000, ourRecord: expect.objectContaining({ status: 'pending' }) }),
      expect.objectContaining({ providerReference: 'prv_unknown', amountMinor: 7_500, ourRecord: null }),
    ]);
    expect(r.missingAtProvider).toEqual([expect.objectContaining({ providerReference: 'prv_ours_only', amountMinor: 2_500 })]);
    expect(r.amountMismatches).toEqual([
      expect.objectContaining({
        providerReference: 'prv_amount',
        ours: { amountMinor: 250_000, currency: 'NGN' },
        provider: { amountMinor: 200_000, currency: 'NGN' },
      }),
    ]);
    expect(hasDiscrepancies(r)).toBe(true);
  });

  it('reports a clean day as clean', async () => {
    const t = await setup();
    const r = reconcile(t.db, '2026-12-09', {
      date: '2026-12-09',
      payments: [{ providerReference: 'prv_next_day', amountMinor: 700, currency: 'USD', status: 'succeeded' }],
    });
    expect(r.summary.matched).toBe(1);
    expect(hasDiscrepancies(r)).toBe(false);
  });
});
