import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeTestApp } from './helpers.js';

describe('POST /transfers', () => {
  let t: ReturnType<typeof makeTestApp>;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    t = makeTestApp();
    alice = await t.createUser('NGN');
    bob = await t.createUser('NGN');
    await t.fund(alice, 10_000, 'NGN');
  });

  it('moves money and both balances are derived from the ledger', async () => {
    const res = await t.transfer(randomUUID(), { fromUserId: alice, toUserId: bob, amountMinor: 2_500, currency: 'NGN' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'completed', amountMinor: 2_500, currency: 'NGN' });
    expect(await t.balance(alice)).toBe(7_500);
    expect(await t.balance(bob)).toBe(2_500);
    expect(t.totalAcrossAccounts()).toBe(0);
  });

  it.each([
    [{ amountMinor: 10.5 }, 'VALIDATION_ERROR'],
    [{ amountMinor: '100' }, 'VALIDATION_ERROR'],
    [{ amountMinor: 0 }, 'VALIDATION_ERROR'],
    [{ amountMinor: -5 }, 'VALIDATION_ERROR'],
    [{ amountMinor: 2 ** 60 }, 'VALIDATION_ERROR'],
    [{ currency: 'EUR' }, 'VALIDATION_ERROR'],
  ])('rejects invalid body %j with %s', async (override, code) => {
    const res = await t.transfer(randomUUID(), { fromUserId: alice, toUserId: bob, amountMinor: 100, currency: 'NGN', ...override });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
  });

  it('GET / lists the endpoints', async () => {
    const res = await t.http.get('/').expect(200);
    const paths = (res.body.endpoints as { method: string; path: string }[]).map((e) => `${e.method} ${e.path}`);
    expect(paths).toContain('POST /transfers');
    expect(paths).toContain('POST /webhooks/provider');
  });

  it('requires an Idempotency-Key', async () => {
    const res = await t.http.post('/transfers').send({ fromUserId: alice, toUserId: bob, amountMinor: 1, currency: 'NGN' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('rejects insufficient funds, cross-currency, same wallet and unknown users with clear codes', async () => {
    const carol = await t.createUser('USD');
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ amountMinor: 10_001 }, 422, 'INSUFFICIENT_FUNDS'],
      [{ toUserId: carol }, 422, 'CURRENCY_MISMATCH'],
      [{ currency: 'USD' }, 422, 'CURRENCY_MISMATCH'],
      [{ toUserId: alice }, 422, 'SAME_WALLET'],
      [{ toUserId: 'usr_nope' }, 404, 'USER_NOT_FOUND'],
    ];
    for (const [override, status, code] of cases) {
      const res = await t.transfer(randomUUID(), { fromUserId: alice, toUserId: bob, amountMinor: 100, currency: 'NGN', ...override });
      expect(res.status, code).toBe(status);
      expect(res.body.error.code).toBe(code);
    }
    expect(await t.balance(alice)).toBe(10_000);
  });

  describe('idempotency', () => {
    it('a retry with the same key and body returns exactly the first response and moves money once', async () => {
      const key = randomUUID();
      const body = { fromUserId: alice, toUserId: bob, amountMinor: 1_000, currency: 'NGN' };
      const first = await t.transfer(key, body);
      const retry = await t.transfer(key, { currency: 'NGN', amountMinor: 1_000, toUserId: bob, fromUserId: alice }); // key order differs
      expect(first.status).toBe(201);
      expect(retry.status).toBe(201);
      expect(retry.text).toBe(first.text); // byte-for-byte identical body (same transfer id, same createdAt)
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(await t.balance(alice)).toBe(9_000);
    });

    it('the same key with a different body returns 409 and does nothing', async () => {
      const key = randomUUID();
      await t.transfer(key, { fromUserId: alice, toUserId: bob, amountMinor: 1_000, currency: 'NGN' }).expect(201);
      const res = await t.transfer(key, { fromUserId: alice, toUserId: bob, amountMinor: 2_000, currency: 'NGN' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await t.balance(alice)).toBe(9_000);
    });

    it('a stored business rejection is replayed too (client must use a new key to try again)', async () => {
      const key = randomUUID();
      const body = { fromUserId: alice, toUserId: bob, amountMinor: 50_000, currency: 'NGN' };
      const first = await t.transfer(key, body);
      expect(first.body.error.code).toBe('INSUFFICIENT_FUNDS');
      await t.fund(alice, 100_000, 'NGN');
      const retry = await t.transfer(key, body);
      expect(retry.status).toBe(422);
      expect(retry.text).toBe(first.text);
      expect((await t.transfer(randomUUID(), body)).status).toBe(201);
    });

    it('many simultaneous requests with one key (first still in flight) all get the first response; one transfer', async () => {
      const key = randomUUID();
      const body = { fromUserId: alice, toUserId: bob, amountMinor: 1_000, currency: 'NGN' };
      const responses = await Promise.all(Array.from({ length: 20 }, () => t.transfer(key, body)));
      const texts = new Set(responses.map((r) => r.text));
      expect(texts.size).toBe(1);
      expect(responses.every((r) => r.status === 201)).toBe(true);
      expect(await t.balance(alice)).toBe(9_000);
      const n = t.db.prepare(`SELECT COUNT(*) AS n FROM transfers`).get() as { n: number };
      expect(n.n).toBe(1);
    });
  });

  it('concurrent transfers from one wallet never overdraw it (in-process)', async () => {
    // 10_000 available, 10 simultaneous transfers of 3_000 -> exactly 3 can succeed.
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        t.transfer(randomUUID(), { fromUserId: alice, toUserId: bob, amountMinor: 3_000, currency: 'NGN' }),
      ),
    );
    const ok = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 422);
    expect(ok).toHaveLength(3);
    expect(rejected.every((r) => r.body.error.code === 'INSUFFICIENT_FUNDS')).toBe(true);
    expect(await t.balance(alice)).toBe(1_000);
    expect(await t.balance(bob)).toBe(9_000);
  });
});
