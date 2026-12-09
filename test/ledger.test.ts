import { describe, expect, it } from 'vitest';
import { openDb, providerClearingAccountId, writeTransaction } from '../src/db.js';
import { findWallet, postEntry } from '../src/ledger.js';
import { createUser } from '../src/users.js';

describe('ledger guarantees enforced by the database', () => {
  function setup() {
    const db = openDb(':memory:');
    const usd = findWallet(db, createUser(db, 'USD').userId)!;
    const usd2 = findWallet(db, createUser(db, 'USD').userId)!;
    const ngn = findWallet(db, createUser(db, 'NGN').userId)!;
    writeTransaction(db, () =>
      postEntry(db, { debitAccountId: providerClearingAccountId('USD'), creditAccountId: usd.id, amountMinor: 100, currency: 'USD', kind: 'topup', reference: 't1' }),
    );
    return { db, usd, usd2, ngn };
  }

  it('is append-only', () => {
    const { db } = setup();
    expect(() => db.prepare(`UPDATE ledger_entries SET amount_minor = 1`).run()).toThrow(/LEDGER_APPEND_ONLY/);
    expect(() => db.prepare(`DELETE FROM ledger_entries`).run()).toThrow(/LEDGER_APPEND_ONLY/);
  });

  it('rejects entries across currencies', () => {
    const { db, usd, ngn } = setup();
    expect(() =>
      writeTransaction(db, () => postEntry(db, { debitAccountId: usd.id, creditAccountId: ngn.id, amountMinor: 1, currency: 'USD', kind: 'transfer', reference: 'x' })),
    ).toThrow(/LEDGER_CURRENCY_MISMATCH/);
  });

  it('rejects a transfer that would overdraw, even if application code forgot to check', () => {
    const { db, usd, usd2 } = setup();
    expect(() =>
      writeTransaction(db, () => postEntry(db, { debitAccountId: usd.id, creditAccountId: usd2.id, amountMinor: 101, currency: 'USD', kind: 'transfer', reference: 'x' })),
    ).toThrow(/INSUFFICIENT_FUNDS/);
  });

  it('rejects non-integer amounts and double-crediting the same top-up', () => {
    const { db, usd } = setup();
    expect(() =>
      db.prepare(`INSERT INTO ledger_entries (debit_account_id, credit_account_id, amount_minor, currency, kind, reference, created_at) VALUES (?, ?, 1.5, 'USD', 'topup', 'f', 'now')`).run(providerClearingAccountId('USD'), usd.id),
    ).toThrow();
    expect(() =>
      writeTransaction(db, () => postEntry(db, { debitAccountId: providerClearingAccountId('USD'), creditAccountId: usd.id, amountMinor: 100, currency: 'USD', kind: 'topup', reference: 't1' })),
    ).toThrow(/UNIQUE/);
  });
});
