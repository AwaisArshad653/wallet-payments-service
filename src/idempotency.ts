import { createHash } from 'node:crypto';
import { writeTransaction, type DB } from './db.js';
import { AppError } from './errors.js';

export interface CommandResult {
  status: number;
  body: unknown;
}

export interface IdempotentResult extends CommandResult {
  /** true when this is a stored response being replayed for a retry. */
  replayed: boolean;
}

/** JSON with object keys sorted, so {a,b} and {b,a} hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function requestHash(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/**
 * Executes `command` at most once per (scope, key).
 *
 * The lookup, the command and the storing of its response all happen inside ONE
 * `BEGIN IMMEDIATE` transaction. Consequences:
 *  - A key is visible only once its effect is committed; there is no "claimed but not
 *    done" row that could be orphaned by a crash.
 *  - A retry that arrives while the first call is still in progress cannot start its
 *    transaction until the first one commits (it waits on SQLite's write lock). It then
 *    finds the stored response and returns it byte-for-byte.
 *  - Same key + different body -> 409 IDEMPOTENCY_KEY_REUSED (not stored).
 *
 * Business rejections (404, 422) ARE stored: a retry of a transfer that failed with
 * INSUFFICIENT_FUNDS returns the same failure. To try again after topping up, the client
 * uses a new key, exactly as with a successful transfer. Unexpected errors (5xx) roll
 * back and store nothing, so the client may safely retry with the same key.
 */
export function runIdempotent(
  db: DB,
  scope: string,
  key: string,
  body: unknown,
  command: () => CommandResult,
): IdempotentResult {
  const hash = requestHash(body);

  return writeTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys WHERE scope = ? AND key = ?`,
      )
      .get(scope, key) as { request_hash: string; response_status: number; response_body: string } | undefined;

    if (existing) {
      if (existing.request_hash !== hash) {
        const err = new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different request body',
        );
        return { status: err.status, body: err.toBody(), replayed: false };
      }
      return { status: existing.response_status, body: JSON.parse(existing.response_body), replayed: true };
    }

    let result: CommandResult;
    try {
      // Nested transaction = SAVEPOINT: if the command throws a business error after a
      // partial write, only its own writes are rolled back and we can still store the
      // error response under the key.
      result = db.transaction(command)();
    } catch (e) {
      if (e instanceof AppError && e.status < 500) {
        result = { status: e.status, body: e.toBody() };
      } else {
        throw e;
      }
    }

    db.prepare(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(scope, key, hash, result.status, JSON.stringify(result.body), new Date().toISOString());

    return { ...result, replayed: false };
  });
}
