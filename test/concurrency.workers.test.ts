import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, providerClearingAccountId, writeTransaction, type DB } from '../src/db.js';
import { balanceOf, findWallet, postEntry } from '../src/ledger.js';
import { createUser } from '../src/users.js';

/**
 * These tests use several OS threads, each with its own database connection, all
 * hitting one SQLite file at the same moment. This is real parallelism (unlike
 * Promise.all in one Node process, which better-sqlite3 serialises anyway), so it
 * actually exercises the BEGIN IMMEDIATE locking.
 */
type Job = { key: string; body: Record<string, unknown> };
type Result = { status: number; body: string };

async function runInParallel(dbPath: string, jobsPerWorker: Job[][]): Promise<Result[]> {
  const barrier = new SharedArrayBuffer(4);
  const workers = jobsPerWorker.map(
    (jobs) =>
      new Worker(new URL('./workers/transfer-worker.ts', import.meta.url), {
        workerData: { dbPath, barrier, jobs },
        execArgv: ['--import', 'tsx'],
      }),
  );
  const ready = workers.map(
    (w) => new Promise<void>((res, rej) => {
      w.once('message', () => res());
      w.once('error', rej);
    }),
  );
  const done = workers.map(
    (w) => new Promise<Result[]>((res, rej) => {
      w.on('message', (m: { results?: Result[] }) => m.results && res(m.results));
      w.on('error', rej);
    }),
  );
  await Promise.all(ready);
  const flag = new Int32Array(barrier);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
  return (await Promise.all(done)).flat();
}

describe('concurrency across separate connections (multi-process equivalent)', () => {
  let dir: string;
  let dbPath: string;
  let db: DB;
  let alice: string;
  let bob: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wallet-test-'));
    dbPath = join(dir, 'wallet.db');
    db = openDb(dbPath);
    alice = createUser(db, 'USD').userId;
    bob = createUser(db, 'USD').userId;
    const wallet = findWallet(db, alice)!;
    writeTransaction(db, () =>
      postEntry(db, {
        debitAccountId: providerClearingAccountId('USD'),
        creditAccountId: wallet.id,
        amountMinor: 10_000,
        currency: 'USD',
        kind: 'topup',
        reference: 'seed',
      }),
    );
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('two (and more) simultaneous transfers from one wallet never overdraw it', async () => {
    // 8 workers x 5 transfers of 3_000 = 120_000 requested from a 10_000 balance.
    const jobs = Array.from({ length: 8 }, () =>
      Array.from({ length: 5 }, () => ({
        key: randomUUID(),
        body: { fromUserId: alice, toUserId: bob, amountMinor: 3_000, currency: 'USD' },
      })),
    );
    const results = await runInParallel(dbPath, jobs);

    expect(results.filter((r) => r.status === 500)).toEqual([]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 422).every((r) => r.body.includes('INSUFFICIENT_FUNDS'))).toBe(true);
    expect(balanceOf(db, findWallet(db, alice)!.id)).toBe(1_000);
    expect(balanceOf(db, findWallet(db, bob)!.id)).toBe(9_000);
  });

  it('the same Idempotency-Key fired from many connections at once yields one transfer and identical responses', async () => {
    const key = randomUUID();
    const body = { fromUserId: alice, toUserId: bob, amountMinor: 1_000, currency: 'USD' };
    const jobs = Array.from({ length: 8 }, () => [{ key, body }]);
    const results = await runInParallel(dbPath, jobs);

    expect(new Set(results.map((r) => `${r.status}|${r.body}`)).size).toBe(1);
    expect(results[0]!.status).toBe(201);
    expect(balanceOf(db, findWallet(db, alice)!.id)).toBe(9_000);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM transfers`).get() as { n: number }).n).toBe(1);
  });
});
