import { randomUUID } from 'node:crypto';
import type { Currency, DB } from './db.js';
import { AppError } from './errors.js';
import { runIdempotent, type CommandResult, type IdempotentResult } from './idempotency.js';
import { balanceOf, findWallet, postEntry } from './ledger.js';
import { asObject, requireAmountMinor, requireCurrency, requireId, requireIdempotencyKey } from './validation.js';

export interface TransferInput {
  fromUserId: string;
  toUserId: string;
  amountMinor: number;
  currency: Currency;
}

export function parseTransferBody(raw: unknown): TransferInput {
  const body = asObject(raw);
  return {
    fromUserId: requireId(body, 'fromUserId'),
    toUserId: requireId(body, 'toUserId'),
    amountMinor: requireAmountMinor(body),
    currency: requireCurrency(body),
  };
}

/**
 * The transfer itself. Runs inside the BEGIN IMMEDIATE transaction opened by
 * runIdempotent, so the balance read below and the entry written after it are atomic
 * with respect to every other writer: no second transfer can read the same balance.
 */
function executeTransfer(db: DB, input: TransferInput): CommandResult {
  if (input.fromUserId === input.toUserId) {
    throw new AppError(422, 'SAME_WALLET', 'fromUserId and toUserId must be different');
  }
  const from = findWallet(db, input.fromUserId);
  if (!from) throw new AppError(404, 'USER_NOT_FOUND', `User ${input.fromUserId} not found`, { field: 'fromUserId' });
  const to = findWallet(db, input.toUserId);
  if (!to) throw new AppError(404, 'USER_NOT_FOUND', `User ${input.toUserId} not found`, { field: 'toUserId' });

  if (from.currency !== input.currency || to.currency !== input.currency) {
    throw new AppError(422, 'CURRENCY_MISMATCH', 'Both wallets must be in the transfer currency', {
      requested: input.currency,
      fromWalletCurrency: from.currency,
      toWalletCurrency: to.currency,
    });
  }

  const available = balanceOf(db, from.id);
  if (available < input.amountMinor) {
    throw new AppError(422, 'INSUFFICIENT_FUNDS', 'The paying wallet does not have enough funds');
  }

  const id = `trf_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const entryId = postEntry(db, {
    debitAccountId: from.id,
    creditAccountId: to.id,
    amountMinor: input.amountMinor,
    currency: input.currency,
    kind: 'transfer',
    reference: id,
  });
  db.prepare(
    `INSERT INTO transfers (id, from_user_id, to_user_id, amount_minor, currency, ledger_entry_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.fromUserId, input.toUserId, input.amountMinor, input.currency, entryId, createdAt);

  return {
    status: 201,
    body: {
      id,
      status: 'completed',
      fromUserId: input.fromUserId,
      toUserId: input.toUserId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      createdAt,
    },
  };
}

/** POST /transfers: validate, then execute at most once per Idempotency-Key. */
export function transfer(db: DB, idempotencyKey: string | undefined, rawBody: unknown): IdempotentResult {
  const key = requireIdempotencyKey(idempotencyKey);
  const input = parseTransferBody(rawBody);
  return runIdempotent(db, 'POST /transfers', key, rawBody, () => executeTransfer(db, input));
}
