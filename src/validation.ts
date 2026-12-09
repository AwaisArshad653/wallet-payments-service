import { CURRENCIES, type Currency } from './db.js';
import { AppError } from './errors.js';

function fail(message: string, field: string): never {
  throw new AppError(400, 'VALIDATION_ERROR', message, { field });
}

export function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

export function requireId(body: Record<string, unknown>, field: string): string {
  const v = body[field];
  if (typeof v !== 'string' || v.trim() === '' || v.length > 100) fail(`${field} must be a non-empty string`, field);
  return v;
}

/**
 * Amounts are whole minor units (kobo, cents) sent as JSON integers.
 * 10.5, "1000", 0, negatives and anything above Number.MAX_SAFE_INTEGER are rejected,
 * so no float ever reaches the ledger.
 */
export function requireAmountMinor(body: Record<string, unknown>, field = 'amountMinor'): number {
  const v = body[field];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    fail(`${field} must be a positive integer amount in minor units (kobo, cents)`, field);
  }
  return v;
}

export function requireCurrency(body: Record<string, unknown>, field = 'currency'): Currency {
  const v = body[field];
  if (typeof v !== 'string' || !(CURRENCIES as readonly string[]).includes(v)) {
    fail(`${field} must be one of ${CURRENCIES.join(', ')}`, field);
  }
  return v as Currency;
}

export function requireIdempotencyKey(header: string | undefined): string {
  if (!header || header.length > 255) {
    throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'An Idempotency-Key header (1-255 chars) is required');
  }
  return header;
}
