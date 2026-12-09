import Database from 'better-sqlite3';

export type DB = Database.Database;

export const CURRENCIES = ['NGN', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

/**
 * Opens (and migrates) the SQLite database.
 *
 * Concurrency model (see README "Concurrency"):
 *  - Every money-moving operation runs in a `BEGIN IMMEDIATE` transaction, which takes
 *    SQLite's single RESERVED (write) lock *before* the first read. Any other connection,
 *    in this process or another, that tries to start a write transaction waits
 *    (busy_timeout) until we commit. So "read balance -> check -> write entry" can never
 *    interleave with another writer.
 *  - WAL mode lets readers (GET balance) proceed while a writer holds the lock.
 */
export function openDb(file = ':memory:', opts: { migrate?: boolean } = {}): DB {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = FULL');
  if (opts.migrate !== false) migrate(db);
  return db;
}

export function migrate(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id          TEXT PRIMARY KEY,
      created_at  TEXT NOT NULL
    );

    -- An account is anything that can hold money in the ledger: a user's wallet, or an
    -- internal account such as the clearing account representing money held at the
    -- payment provider.
    CREATE TABLE IF NOT EXISTS accounts (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('user_wallet', 'provider_clearing')),
      user_id     TEXT UNIQUE REFERENCES users(id),
      currency    TEXT NOT NULL CHECK (currency IN ('NGN', 'USD')),
      created_at  TEXT NOT NULL,
      CHECK ((kind = 'user_wallet') = (user_id IS NOT NULL))
    );

    -- The double-entry ledger. Each row moves amount_minor from debit_account to
    -- credit_account, so every row balances by construction and the sum of all account
    -- balances is always zero. Balances are derived from this table only.
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      debit_account_id   TEXT NOT NULL REFERENCES accounts(id),
      credit_account_id  TEXT NOT NULL REFERENCES accounts(id),
      amount_minor       INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
      currency           TEXT NOT NULL,
      kind               TEXT NOT NULL CHECK (kind IN ('transfer', 'topup', 'refund')),
      -- What caused the entry (transfer id, top-up id, refund id). UNIQUE(kind, reference)
      -- is the database-level guarantee that a top-up is credited, or a refund debited,
      -- at most once, no matter how many times an event is delivered.
      reference          TEXT NOT NULL,
      created_at         TEXT NOT NULL,
      CHECK (debit_account_id <> credit_account_id),
      UNIQUE (kind, reference)
    );
    CREATE INDEX IF NOT EXISTS ledger_debit_idx  ON ledger_entries (debit_account_id);
    CREATE INDEX IF NOT EXISTS ledger_credit_idx ON ledger_entries (credit_account_id);

    -- Both sides of an entry must be in the entry's currency (no implicit FX).
    CREATE TRIGGER IF NOT EXISTS ledger_currency_check
    BEFORE INSERT ON ledger_entries
    WHEN (SELECT currency FROM accounts WHERE id = NEW.debit_account_id)  IS NOT NEW.currency
      OR (SELECT currency FROM accounts WHERE id = NEW.credit_account_id) IS NOT NEW.currency
    BEGIN
      SELECT RAISE(ABORT, 'LEDGER_CURRENCY_MISMATCH');
    END;

    -- Defence in depth: even if application code had a bug, a transfer can never leave
    -- the paying wallet negative.
    CREATE TRIGGER IF NOT EXISTS ledger_no_overdraft_on_transfer
    AFTER INSERT ON ledger_entries
    WHEN NEW.kind = 'transfer' AND (
      COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE credit_account_id = NEW.debit_account_id), 0)
    - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE debit_account_id  = NEW.debit_account_id), 0)
    ) < 0
    BEGIN
      SELECT RAISE(ABORT, 'INSUFFICIENT_FUNDS');
    END;

    -- The ledger is append-only. Corrections are new, compensating entries.
    CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'LEDGER_APPEND_ONLY'); END;
    CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'LEDGER_APPEND_ONLY'); END;

    CREATE TABLE IF NOT EXISTS transfers (
      id               TEXT PRIMARY KEY,
      from_user_id     TEXT NOT NULL REFERENCES users(id),
      to_user_id       TEXT NOT NULL REFERENCES users(id),
      amount_minor     INTEGER NOT NULL,
      currency         TEXT NOT NULL,
      ledger_entry_id  INTEGER NOT NULL REFERENCES ledger_entries(id),
      created_at       TEXT NOT NULL
    );

    -- Idempotency records are written in the SAME transaction as the effect they
    -- describe, so a key exists if and only if its effect has been committed.
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      scope            TEXT NOT NULL,
      key              TEXT NOT NULL,
      request_hash     TEXT NOT NULL,
      response_status  INTEGER NOT NULL,
      response_body    TEXT NOT NULL,
      created_at       TEXT NOT NULL,
      PRIMARY KEY (scope, key)
    );

    CREATE TABLE IF NOT EXISTS topups (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL REFERENCES users(id),
      amount_minor        INTEGER NOT NULL CHECK (amount_minor > 0),
      currency            TEXT NOT NULL,
      provider_reference  TEXT NOT NULL UNIQUE,
      status              TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'needs_review')),
      refunded_minor      INTEGER NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor),
      succeeded_at        TEXT,
      review_reason       TEXT,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS topups_succeeded_at_idx ON topups (status, succeeded_at);

    -- Webhook inbox. Every verified event is stored once (event_id is the primary key,
    -- so duplicates are dropped) and processed asynchronously. processed_at stays NULL
    -- until the event has been applied or deliberately ignored; that is how an early
    -- "refunded" waits for its "succeeded", and how a crash after acking is recovered.
    CREATE TABLE IF NOT EXISTS provider_events (
      event_id            TEXT PRIMARY KEY,
      type                TEXT NOT NULL,
      provider_reference  TEXT NOT NULL,
      payload             TEXT NOT NULL,
      received_at         TEXT NOT NULL,
      processed_at        TEXT,
      outcome             TEXT
    );
    CREATE INDEX IF NOT EXISTS provider_events_pending_idx
      ON provider_events (provider_reference) WHERE processed_at IS NULL;
  `);

  const now = new Date().toISOString();
  const insertClearing = db.prepare(
    `INSERT OR IGNORE INTO accounts (id, kind, user_id, currency, created_at)
     VALUES (?, 'provider_clearing', NULL, ?, ?)`,
  );
  for (const currency of CURRENCIES) insertClearing.run(providerClearingAccountId(currency), currency, now);
}

export function providerClearingAccountId(currency: Currency): string {
  return `provider_clearing:${currency}`;
}

/** Runs fn inside BEGIN IMMEDIATE ... COMMIT (rolls back if fn throws). */
export function writeTransaction<T>(db: DB, fn: () => T): T {
  return db.transaction(fn).immediate();
}
