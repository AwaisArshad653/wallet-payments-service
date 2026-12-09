import { randomUUID } from 'node:crypto';
import { writeTransaction, type Currency, type DB } from './db.js';
import { AppError } from './errors.js';
import { balanceOf, entriesFor, findWallet } from './ledger.js';

export interface CreatedUser {
  userId: string;
  walletId: string;
  currency: Currency;
}

/** A user and their single wallet are created together. */
export function createUser(db: DB, currency: Currency, userId: string = `usr_${randomUUID()}`): CreatedUser {
  return writeTransaction(db, () => {
    const now = new Date().toISOString();
    const walletId = `wal_${randomUUID()}`;
    db.prepare(`INSERT INTO users (id, created_at) VALUES (?, ?)`).run(userId, now);
    db.prepare(
      `INSERT INTO accounts (id, kind, user_id, currency, created_at) VALUES (?, 'user_wallet', ?, ?, ?)`,
    ).run(walletId, userId, currency, now);
    return { userId, walletId, currency };
  });
}

export function getWalletView(db: DB, userId: string) {
  const wallet = findWallet(db, userId);
  if (!wallet) throw new AppError(404, 'USER_NOT_FOUND', `User ${userId} not found`);
  const balanceMinor = balanceOf(db, wallet.id);
  return {
    userId,
    walletId: wallet.id,
    currency: wallet.currency,
    balanceMinor,
    // Negative only after a provider refund of money the user had already spent (see README).
    status: balanceMinor < 0 ? 'in_debt' : 'ok',
    entries: entriesFor(db, wallet.id, 50).map((e) => ({
      id: e.id,
      kind: e.kind,
      reference: e.reference,
      direction: e.credit_account_id === wallet.id ? 'credit' : 'debit',
      amountMinor: e.amount_minor,
      createdAt: e.created_at,
    })),
  };
}
