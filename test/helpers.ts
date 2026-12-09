import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { openDb, type Currency, type DB } from '../src/db.js';
import type { TopupOptions } from '../src/topups.js';
import { EventProcessor, sign, SIGNATURE_HEADER } from '../src/webhooks.js';

export const TEST_SECRET = 'whsec_test_for_unit_tests';

export function makeTestApp(opts: { db?: DB; topupOptions?: TopupOptions } = {}) {
  const db = opts.db ?? openDb(':memory:');
  const processor = new EventProcessor(db);
  const app = createApp({ db, webhookSecret: TEST_SECRET, processor, topupOptions: opts.topupOptions });
  const http = request(app);

  async function createUser(currency: Currency): Promise<string> {
    const res = await http.post('/users').send({ currency }).expect(201);
    return res.body.userId as string;
  }

  async function balance(userId: string): Promise<number> {
    const res = await http.get(`/users/${userId}/wallet`).expect(200);
    return res.body.balanceMinor as number;
  }

  /** Takes a loose object on purpose: tests also send events the service must reject. */
  function sendWebhook(event: Record<string, unknown>, signature?: string) {
    const raw = JSON.stringify({ occurredAt: new Date().toISOString(), ...event });
    return http
      .post('/webhooks/provider')
      .set('Content-Type', 'application/json')
      .set(SIGNATURE_HEADER, signature ?? sign(TEST_SECRET, raw))
      .send(raw);
  }

  async function createTopup(userId: string, amountMinor: number, currency: Currency) {
    const res = await http
      .post('/topups')
      .set('Idempotency-Key', randomUUID())
      .send({ userId, amountMinor, currency })
      .expect(201);
    return res.body as { id: string; providerReference: string };
  }

  /** Funds a wallet through the real flow: top-up + signed "succeeded" webhook. */
  async function fund(userId: string, amountMinor: number, currency: Currency) {
    const t = await createTopup(userId, amountMinor, currency);
    await sendWebhook({
      eventId: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      providerReference: t.providerReference,
      amountMinor,
      currency,
    }).expect(200);
    await processor.drain();
    return t;
  }

  function transfer(key: string, body: Record<string, unknown>) {
    return http.post('/transfers').set('Idempotency-Key', key).send(body);
  }

  /** Double-entry invariant: all account balances together always sum to zero. */
  function totalAcrossAccounts(): number {
    const rows = db.prepare(`SELECT id FROM accounts`).all() as { id: string }[];
    let total = 0;
    for (const { id } of rows) {
      const r = db
        .prepare(
          `SELECT COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE credit_account_id = @id),0)
                - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE debit_account_id = @id),0) AS b`,
        )
        .get({ id }) as { b: number };
      total += r.b;
    }
    return total;
  }

  return { db, processor, app, http, createUser, balance, sendWebhook, createTopup, fund, transfer, totalAcrossAccounts };
}
