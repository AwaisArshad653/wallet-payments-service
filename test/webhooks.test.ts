import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeTestApp } from './helpers.js';

describe('provider top-ups and webhooks', () => {
  let t: ReturnType<typeof makeTestApp>;
  let user: string;
  let other: string;

  beforeEach(async () => {
    t = makeTestApp();
    user = await t.createUser('USD');
    other = await t.createUser('USD');
  });

  const events = (ref: string) => ({
    succeeded: (amountMinor = 10_000, eventId = `evt_${randomUUID()}`) => ({
      eventId, type: 'payment.succeeded', providerReference: ref, amountMinor, currency: 'USD',
    }),
    failed: (eventId = `evt_${randomUUID()}`) => ({
      eventId, type: 'payment.failed', providerReference: ref, amountMinor: 10_000, currency: 'USD',
    }),
    refunded: (amountMinor: number, refundId: string, eventId = `evt_${randomUUID()}`) => ({
      eventId, type: 'payment.refunded', providerReference: ref, amountMinor, currency: 'USD', refundId,
    }),
  });

  it('POST /topups creates a pending top-up with a provider reference; nothing is credited yet', async () => {
    const res = await t.http.post('/topups').set('Idempotency-Key', 'k1').send({ userId: user, amountMinor: 10_000, currency: 'USD' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', amountMinor: 10_000, refundedMinor: 0 });
    expect(res.body.providerReference).toMatch(/^prv_/);
    expect(await t.balance(user)).toBe(0);
  });

  it('a succeeded webhook credits the wallet exactly once', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    await t.sendWebhook(events(topup.providerReference).succeeded()).expect(200);
    await t.processor.drain();
    expect(await t.balance(user)).toBe(10_000);
    expect((await t.http.get(`/topups/${topup.id}`)).body.status).toBe('succeeded');
  });

  describe('signature', () => {
    it('rejects a bad signature with 401 and stores nothing', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const res = await t.sendWebhook(events(topup.providerReference).succeeded(), 'ab'.repeat(32));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
      await t.processor.drain();
      expect(await t.balance(user)).toBe(0);
      expect((t.db.prepare('SELECT COUNT(*) AS n FROM provider_events').get() as { n: number }).n).toBe(0);
    });

    it('rejects a missing or malformed signature', async () => {
      const raw = JSON.stringify(events('prv_x').succeeded());
      const res = await t.http.post('/webhooks/provider').set('Content-Type', 'application/json').send(raw);
      expect(res.status).toBe(401);
      const res2 = await t.sendWebhook(events('prv_x').succeeded(), 'not-hex');
      expect(res2.status).toBe(401);
    });

    it('rejects a body that was changed after signing (signature is over the raw bytes)', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const { sign } = await import('../src/webhooks.js');
      const original = JSON.stringify(events(topup.providerReference).succeeded(10_000));
      const signature = sign('whsec_test_for_unit_tests', original);
      const tampered = original.replace('10000', '99999');
      const res = await t.http.post('/webhooks/provider').set('Content-Type', 'application/json')
        .set('X-Provider-Signature', signature).send(tampered);
      expect(res.status).toBe(401);
    });
  });

  it('ignores duplicate deliveries of the same event', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    const e = events(topup.providerReference).succeeded(10_000, 'evt_dup');
    const first = await t.sendWebhook(e);
    const second = await t.sendWebhook(e);
    const third = await t.sendWebhook(e);
    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    expect(first.body.duplicate).toBe(false);
    expect(second.body.duplicate).toBe(true);
    await t.processor.drain();
    expect(await t.balance(user)).toBe(10_000);
  });

  it('two different "succeeded" events for the same payment still credit once', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    await t.sendWebhook(events(topup.providerReference).succeeded()).expect(200);
    await t.sendWebhook(events(topup.providerReference).succeeded()).expect(200);
    await t.processor.drain();
    expect(await t.balance(user)).toBe(10_000);
    const credits = t.db.prepare(`SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'topup'`).get() as { n: number };
    expect(credits.n).toBe(1);
  });

  it('answers before applying money movements (processing is off the request path)', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    // Hold the processor so we can observe the state at the moment the ack is sent.
    const held: string[] = [];
    const realSchedule = t.processor.schedule.bind(t.processor);
    t.processor.schedule = (ref: string) => void held.push(ref);

    const res = await t.sendWebhook(events(topup.providerReference).succeeded());
    expect(res.status).toBe(200);
    expect(await t.balance(user)).toBe(0); // acked: stored in the inbox, money not moved yet
    const row = t.db.prepare(`SELECT processed_at FROM provider_events`).get() as { processed_at: string | null };
    expect(row.processed_at).toBeNull();

    t.processor.schedule = realSchedule;
    held.forEach((ref) => t.processor.schedule(ref));
    await t.processor.drain();
    expect(await t.balance(user)).toBe(10_000);
  });

  describe('out-of-order events', () => {
    it('"refunded" arriving before "succeeded" waits, then both apply in the right order', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const ev = events(topup.providerReference);

      await t.sendWebhook(ev.refunded(3_000, 'rfd_1')).expect(200);
      await t.processor.drain();
      expect(await t.balance(user)).toBe(0); // nothing to refund yet, and nothing went negative
      const early = t.db.prepare(`SELECT processed_at, outcome FROM provider_events`).get() as { processed_at: string | null; outcome: string };
      expect(early).toEqual({ processed_at: null, outcome: 'deferred_until_succeeded' });

      await t.sendWebhook(ev.succeeded()).expect(200);
      await t.processor.drain();
      expect(await t.balance(user)).toBe(7_000);
      const topupNow = (await t.http.get(`/topups/${topup.id}`)).body;
      expect(topupNow).toMatchObject({ status: 'succeeded', refundedMinor: 3_000 });
      const unprocessed = t.db.prepare(`SELECT COUNT(*) AS n FROM provider_events WHERE processed_at IS NULL`).get() as { n: number };
      expect(unprocessed.n).toBe(0);
    });

    it('every arrival order of succeeded + two partial refunds + duplicates ends in the same state', async () => {
      const orders = [
        ['s', 'r1', 'r2'], ['r1', 's', 'r2'], ['r2', 'r1', 's'], ['r1', 'r2', 's', 'r1', 's'],
      ];
      for (const order of orders) {
        const u = await t.createUser('USD');
        const topup = await t.createTopup(u, 10_000, 'USD');
        const ev = events(topup.providerReference);
        const byName = {
          s: ev.succeeded(10_000, `evt_s_${topup.id}`),
          r1: ev.refunded(2_000, 'rfd_a', `evt_r1_${topup.id}`),
          r2: ev.refunded(1_500, 'rfd_b', `evt_r2_${topup.id}`),
        };
        for (const name of order) {
          await t.sendWebhook(byName[name as keyof typeof byName]).expect(200);
          await t.processor.drain();
        }
        expect(await t.balance(u), order.join(',')).toBe(6_500);
      }
      expect(t.totalAcrossAccounts()).toBe(0);
    });

    it('"failed" then "succeeded" credits (provider is source of truth for capture); "failed" after success is ignored', async () => {
      const a = await t.createTopup(user, 10_000, 'USD');
      await t.sendWebhook(events(a.providerReference).failed()).expect(200);
      await t.processor.drain();
      expect((await t.http.get(`/topups/${a.id}`)).body.status).toBe('failed');
      await t.sendWebhook(events(a.providerReference).succeeded()).expect(200);
      await t.sendWebhook(events(a.providerReference).failed()).expect(200);
      await t.processor.drain();
      expect(await t.balance(user)).toBe(10_000);
      expect((await t.http.get(`/topups/${a.id}`)).body.status).toBe('succeeded');
    });
  });

  describe('refunds', () => {
    it('a refund of money the user already spent takes the wallet negative (debt) and blocks transfers out', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const ev = events(topup.providerReference);
      await t.sendWebhook(ev.succeeded()).expect(200);
      await t.processor.drain();
      await t.transfer(randomUUID(), { fromUserId: user, toUserId: other, amountMinor: 9_000, currency: 'USD' }).expect(201);

      await t.sendWebhook(ev.refunded(4_000, 'rfd_1')).expect(200);
      await t.processor.drain();

      const wallet = (await t.http.get(`/users/${user}/wallet`)).body;
      expect(wallet).toMatchObject({ balanceMinor: -3_000, status: 'in_debt' });
      const outcome = t.db.prepare(`SELECT outcome FROM provider_events WHERE type = 'payment.refunded'`).get() as { outcome: string };
      expect(outcome.outcome).toBe('applied_refund_wallet_negative');

      const blocked = await t.transfer(randomUUID(), { fromUserId: user, toUserId: other, amountMinor: 1, currency: 'USD' });
      expect(blocked.body.error.code).toBe('INSUFFICIENT_FUNDS');

      // The next top-up pays the debt off first.
      await t.fund(user, 5_000, 'USD');
      expect(await t.balance(user)).toBe(2_000);
      expect(t.totalAcrossAccounts()).toBe(0);
    });

    it('refunds can never exceed the captured amount', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const ev = events(topup.providerReference);
      await t.sendWebhook(ev.succeeded()).expect(200);
      await t.sendWebhook(ev.refunded(6_000, 'rfd_1')).expect(200);
      await t.sendWebhook(ev.refunded(6_000, 'rfd_2')).expect(200);
      await t.processor.drain();
      expect(await t.balance(user)).toBe(4_000);
      const rows = t.db.prepare(`SELECT outcome FROM provider_events WHERE type = 'payment.refunded' ORDER BY event_id`).all() as { outcome: string }[];
      expect(rows.map((r) => r.outcome).sort()).toEqual(['applied_refund', 'rejected_exceeds_captured_amount']);
    });

    it('the same refundId delivered under two event ids is applied once', async () => {
      const topup = await t.createTopup(user, 10_000, 'USD');
      const ev = events(topup.providerReference);
      await t.sendWebhook(ev.succeeded()).expect(200);
      await t.sendWebhook(ev.refunded(1_000, 'rfd_1')).expect(200);
      await t.sendWebhook(ev.refunded(1_000, 'rfd_1')).expect(200);
      await t.processor.drain();
      expect(await t.balance(user)).toBe(9_000);
    });
  });

  it('a "succeeded" with a different amount than we asked for is not credited and goes to review', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    await t.sendWebhook(events(topup.providerReference).succeeded(99_999)).expect(200);
    await t.processor.drain();
    expect(await t.balance(user)).toBe(0);
    expect((await t.http.get(`/topups/${topup.id}`)).body).toMatchObject({ status: 'needs_review' });
  });

  it('events for an unknown reference are kept in the inbox, not lost', async () => {
    await t.sendWebhook(events('prv_unknown').succeeded()).expect(200);
    await t.processor.drain();
    const row = t.db.prepare(`SELECT processed_at, outcome FROM provider_events`).get();
    expect(row).toEqual({ processed_at: null, outcome: 'unmatched_reference' });
  });

  it('events received before a crash are processed by the recovery sweep', async () => {
    const topup = await t.createTopup(user, 10_000, 'USD');
    // Simulate "acked, then process died before processing": write to the inbox only.
    const { recordEvent } = await import('../src/webhooks.js');
    recordEvent(t.db, { ...events(topup.providerReference).succeeded(), occurredAt: new Date().toISOString() } as never);
    expect(await t.balance(user)).toBe(0);
    t.processor.processAllPending();
    await t.processor.drain();
    expect(await t.balance(user)).toBe(10_000);
  });
});
