import type { Currency, DB } from './db.js';

export interface WalletAccount {
  id: string;
  userId: string;
  currency: Currency;
}

export function findWallet(db: DB, userId: string): WalletAccount | undefined {
  const row = db
    .prepare(`SELECT id, user_id, currency FROM accounts WHERE kind = 'user_wallet' AND user_id = ?`)
    .get(userId) as { id: string; user_id: string; currency: Currency } | undefined;
  return row && { id: row.id, userId: row.user_id, currency: row.currency };
}

/** Balance = credits - debits, computed from the ledger. There is no stored balance. */
export function balanceOf(db: DB, accountId: string): number {
  const row = db
    .prepare(
      `SELECT
         COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE credit_account_id = @id), 0)
       - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE debit_account_id  = @id), 0)
         AS balance`,
    )
    .get({ id: accountId }) as { balance: number };
  return row.balance;
}

export type EntryKind = 'transfer' | 'topup' | 'refund';

export interface NewEntry {
  debitAccountId: string;
  creditAccountId: string;
  amountMinor: number;
  currency: Currency;
  kind: EntryKind;
  reference: string;
}

/** Appends one balanced entry. Must be called inside a write transaction. */
export function postEntry(db: DB, e: NewEntry): number {
  if (!db.inTransaction) throw new Error('postEntry must run inside a transaction');
  if (!Number.isSafeInteger(e.amountMinor) || e.amountMinor <= 0) {
    throw new Error(`invalid ledger amount ${e.amountMinor}`);
  }
  const info = db
    .prepare(
      `INSERT INTO ledger_entries
         (debit_account_id, credit_account_id, amount_minor, currency, kind, reference, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(e.debitAccountId, e.creditAccountId, e.amountMinor, e.currency, e.kind, e.reference, new Date().toISOString());
  return Number(info.lastInsertRowid);
}

export interface LedgerEntryRow {
  id: number;
  debit_account_id: string;
  credit_account_id: string;
  amount_minor: number;
  currency: Currency;
  kind: EntryKind;
  reference: string;
  created_at: string;
}

export function entriesFor(db: DB, accountId: string, limit = 100): LedgerEntryRow[] {
  return db
    .prepare(
      `SELECT * FROM ledger_entries
       WHERE debit_account_id = ? OR credit_account_id = ?
       ORDER BY id DESC LIMIT ?`,
    )
    .all(accountId, accountId, limit) as LedgerEntryRow[];
}
