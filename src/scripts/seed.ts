/**
 * Builds a demo database (default data/demo.db) whose top-ups line up with
 * fixtures/provider-report-2026-12-08.json, including deliberate discrepancies:
 *
 *   prv_demo_001  USD   5000  succeeded both sides           -> matched
 *   prv_demo_002  NGN 250000  provider reports 200000        -> amount mismatch
 *   prv_demo_003  USD   2500  we credited, provider lacks it -> missing at provider
 *   prv_demo_004  NGN 100000  webhook never arrived (pending)-> missing in our records
 *   prv_unknown_999           provider only, no top-up at all-> missing in our records
 *   prv_demo_005  USD   1000  failed both sides              -> ignored
 */
import { existsSync, rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openDb } from '../db.js';
import { createTopup } from '../topups.js';
import { createUser } from '../users.js';
import { processReference, recordEvent, type ProviderEvent } from '../webhooks.js';

const { values } = parseArgs({ options: { db: { type: 'string', default: 'data/demo.db' } } });
const dbPath = values.db!;
for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix);
const db = openDb(dbPath);

const alice = createUser(db, 'USD', 'usr_alice');
const bob = createUser(db, 'NGN', 'usr_bob');

function topup(userId: string, amountMinor: number, currency: 'USD' | 'NGN', ref: string) {
  createTopup(db, `seed-${ref}`, { userId, amountMinor, currency }, { createProviderReference: () => ref });
}
function deliver(e: Omit<ProviderEvent, 'occurredAt'> & { occurredAt?: string }) {
  recordEvent(db, { occurredAt: '2026-12-08T10:00:00.000Z', ...e });
  processReference(db, e.providerReference);
}

topup(alice.userId, 5000, 'USD', 'prv_demo_001');
deliver({ eventId: 'evt_001', type: 'payment.succeeded', providerReference: 'prv_demo_001', amountMinor: 5000, currency: 'USD' });

topup(bob.userId, 250000, 'NGN', 'prv_demo_002');
deliver({ eventId: 'evt_002', type: 'payment.succeeded', providerReference: 'prv_demo_002', amountMinor: 250000, currency: 'NGN' });

topup(alice.userId, 2500, 'USD', 'prv_demo_003');
deliver({ eventId: 'evt_003', type: 'payment.succeeded', providerReference: 'prv_demo_003', amountMinor: 2500, currency: 'USD' });

topup(bob.userId, 100000, 'NGN', 'prv_demo_004'); // stays pending

topup(alice.userId, 1000, 'USD', 'prv_demo_005');
deliver({ eventId: 'evt_005', type: 'payment.failed', providerReference: 'prv_demo_005', amountMinor: 1000, currency: 'USD' });

db.close();
console.log(`seeded ${dbPath}: users usr_alice (USD), usr_bob (NGN)`);
