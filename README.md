# Wallet & payments service

A small wallet service in Node.js + TypeScript (Express 5, SQLite via `better-sqlite3`):

- wallets in NGN or USD, amounts in integer minor units, a double-entry ledger as the only source of balances;
- `POST /transfers` with idempotency keys and protection against concurrent overdraw;
- top-ups confirmed by HMAC-signed provider webhooks (duplicates, out-of-order events, partial refunds);
- a daily reconciliation script against a provider report.

## Running it

Requires Node.js 20.6+ (developed on Node 22). No database server is needed.

```bash
npm install
npm test             # 40 tests, including a multi-threaded concurrency test
npm run typecheck
npm start            # http://localhost:3000, database in data/wallet.db
```

Environment variables: `PORT` (3000), `DB_PATH` (`data/wallet.db`), `WEBHOOK_SECRET` (a test secret is the default; see `src/config.ts`).

### Try it by hand

```bash
# two USD users
curl -s -XPOST localhost:3000/users -H 'content-type: application/json' -d '{"currency":"USD"}'
# -> {"userId":"usr_...","walletId":"wal_...","currency":"USD"}

# a pending top-up; note the providerReference
curl -s -XPOST localhost:3000/topups -H 'content-type: application/json' -H 'Idempotency-Key: top-1' \
  -d '{"userId":"<USER_A>","amountMinor":5000,"currency":"USD"}'

# the provider confirms it (sign the exact body you send)
BODY='{"eventId":"evt_1","type":"payment.succeeded","providerReference":"<REF>","amountMinor":5000,"currency":"USD"}'
SIG=$(npm run --silent sign-webhook -- "$BODY")
curl -s -XPOST localhost:3000/webhooks/provider -H 'content-type: application/json' -H "X-Provider-Signature: $SIG" -d "$BODY"

# transfer, then retry with the same key: identical response, header Idempotent-Replayed: true
curl -si -XPOST localhost:3000/transfers -H 'content-type: application/json' -H 'Idempotency-Key: trf-1' \
  -d '{"fromUserId":"<USER_A>","toUserId":"<USER_B>","amountMinor":1200,"currency":"USD"}'

curl -s localhost:3000/users/<USER_A>/wallet    # balance + recent ledger entries
```

### Reconciliation

```bash
npm run seed         # builds data/demo.db with top-ups that match fixtures/provider-report-2026-12-08.json
npm run reconcile -- --db data/demo.db --date 2026-12-08 --report fixtures/provider-report-2026-12-08.json
```

It prints JSON with `missingInOurRecords`, `missingAtProvider` and `amountMismatches`, and exits with code 1 when there are discrepancies, so a cron job can alert on it. The demo data has one of each, plus a payment whose webhook never arrived (shown with `ourRecord.status: "pending"`, which tells ops what went wrong).

## API

| Method & path | Notes |
|---|---|
| `GET /` | Lists these endpoints (handy when opening the server in a browser). |
| `POST /users` `{currency}` | Creates a user and their single wallet. |
| `GET /users/:id/wallet` | Balance (derived from the ledger), `status: ok \| in_debt`, last 50 entries. |
| `POST /transfers` `{fromUserId,toUserId,amountMinor,currency}` + `Idempotency-Key` | `201` on success. |
| `POST /topups` `{userId,amountMinor,currency}` + `Idempotency-Key` | `201` with `status: "pending"` and a `providerReference`. |
| `GET /topups/:id` | Status and `refundedMinor`. |
| `POST /webhooks/provider` + `X-Provider-Signature` | Provider events; see the contract at the top of `src/webhooks.ts`. |

Errors always look like `{"error":{"code":"INSUFFICIENT_FUNDS","message":"...","details":{...}}}`:

| Code | HTTP | When |
|---|---|---|
| `VALIDATION_ERROR` | 400 | Bad body. `amountMinor` must be a JSON integer > 0 (`10.5`, `"100"`, `0`, unsafe integers are rejected). |
| `MISSING_IDEMPOTENCY_KEY` | 400 | No `Idempotency-Key` header. |
| `USER_NOT_FOUND` | 404 | Unknown `fromUserId`/`toUserId`/`userId` (`details.field` says which). |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Same key, different body. |
| `SAME_WALLET` | 422 | `fromUserId == toUserId`. |
| `CURRENCY_MISMATCH` | 422 | A wallet isn't in the requested currency (no FX). |
| `INSUFFICIENT_FUNDS` | 422 | Balance would go negative. |
| `INVALID_SIGNATURE` | 401 | Webhook HMAC missing or wrong. |
| `BUSY_RETRY` | 503 | Lock wait timed out; nothing was committed, retry with the same key. |

## Design decisions

### Ledger

- `ledger_entries` rows each have a `debit_account_id`, a `credit_account_id` and a positive integer `amount_minor`. One row is one balanced movement, so the ledger balances by construction, and the sum of every account's balance is always zero (the tests check this).
- Accounts are user wallets plus one `provider_clearing:<currency>` account per currency, which is the counter-account for money held at the payment provider. A top-up debits clearing and credits the wallet; a refund does the reverse.
- **A balance is `SUM(credits) - SUM(debits)` for the account.** There is no balance column anyone can edit.
- The database enforces the rules as well as the code does:
  - `CHECK` that amounts are integers > 0;
  - a trigger rejecting entries whose accounts are in a different currency;
  - triggers making the table append-only (corrections are new entries);
  - `UNIQUE(kind, reference)`, so a top-up can be credited and a refund debited only once;
  - an `AFTER INSERT` trigger that aborts any `transfer` entry leaving the payer negative. This is a second line of defence behind the application check.
- Amounts are JS numbers, checked with `Number.isSafeInteger` at the API edge (max ≈ 9×10^15 minor units). SQLite stores them as 64-bit integers, so no floats are ever involved.

### Concurrency: why two simultaneous transfers can't overdraw

SQLite has a single writer lock per database. Every money-moving operation runs inside `BEGIN IMMEDIATE` (`writeTransaction` in `src/db.ts`), which takes that lock **before the first read**. The sequence "read balance → check ≥ amount → insert entry" runs entirely under the lock, so a second transfer from any connection, in this process or another, waits (`busy_timeout` 5 s) and then reads the balance that already includes the first transfer. WAL mode keeps reads (`GET /wallet`) from blocking on writers.

Within one Node process, `better-sqlite3` is synchronous, so requests are serialised anyway. That alone would make a `Promise.all` test pass trivially, so `test/concurrency.workers.test.ts` goes further: it starts 8 worker threads, each with **its own connection** to one database file, holds them on an `Atomics.wait` barrier and releases them at the same instant. 40 transfers of 3,000 against a balance of 10,000 always produce exactly 3 successes. As a negative control I swapped `.immediate()` for a plain deferred transaction, and that test fails: SQLite's lock upgrade errors with `SQLITE_BUSY` and the same-key test creates two transfers. So the test really exercises the lock.

With PostgreSQL the equivalent is `SELECT ... FROM accounts WHERE id = $from FOR UPDATE` at the start of the transaction (row lock on the paying wallet, so unrelated wallets don't contend), or a `SERIALIZABLE` transaction with retry.

### Idempotency, including "first call still in progress"

The idempotency record is written **in the same transaction as the transfer** (`src/idempotency.ts`):

1. `BEGIN IMMEDIATE`;
2. look up `(scope, key)`. If found with the same body hash, return the stored status and body exactly. If found with a different hash, return `409`;
3. otherwise run the transfer and store `{status, body}` under the key;
4. `COMMIT`.

So there is never a "claimed but unfinished" row that a crash could leave behind. A duplicate that arrives while the first call is in progress blocks on the write lock in step 1 and then sees the committed response. The worker test fires one key from 8 connections at once and gets 8 byte-identical responses and 1 transfer.

- The body hash is SHA-256 of canonical JSON (sorted keys), so key order doesn't matter.
- **Business rejections are stored too.** A retried `INSUFFICIENT_FUNDS` returns the same `422` even if the wallet was topped up in between, because the key names *that attempt*. To try again, the client uses a new key (Stripe works the same way). Validation errors (400) happen before the key is used, and unexpected 5xx errors roll back, so the client can retry those with the same key.
- This relies on the operation being local to the DB. If a transfer had to call an external system mid-way, I would not hold a DB lock across the network. I'd switch to an explicit `in_progress` row with a lease, and make duplicates wait or get `409 IN_PROGRESS` while it is held.

### Webhooks

- **Signature:** `X-Provider-Signature` = hex HMAC-SHA256 of the **raw body bytes**. The route uses `express.raw`, not the JSON parser, so we verify exactly what was sent. The comparison is constant-time. A bad or missing signature gets `401` and nothing is stored.
- **Answer fast:** the handler verifies, parses, does one `INSERT OR IGNORE` into the `provider_events` inbox and returns `200`. The money movement happens after the response (`EventProcessor`, via `setImmediate`). The inbox is durable: if the process dies after acking, the sweep at start-up and every 30 s processes anything with `processed_at IS NULL`. There is a test for this.
- **Duplicates:** `event_id` is the inbox primary key, so a redelivery is dropped (`{"duplicate":true}`, still `200` so the provider stops retrying). Independently, the ledger's `UNIQUE(kind, reference)` means two *different* event ids describing the same success or the same `refundId` still move money once.
- **Out of order:** processing does not trust arrival order. For a provider reference, each pass applies outcome events (`succeeded`/`failed`) first, then refunds. A refund for a top-up that hasn't succeeded yet stays in the inbox (`outcome = deferred_until_succeeded`) and is applied on the pass the `succeeded` event triggers. A test runs several arrival orders, with duplicates, and checks that they all end in the same balance.
- **Credit exactly once:** the status check, the write lock and the unique ledger reference together. A `succeeded` whose amount or currency differs from what we requested is **not** credited; the top-up goes to `needs_review`. A `failed` followed by `succeeded` is credited, because the provider is the source of truth for whether money was captured. A `failed` after `succeeded` is ignored.
- Events for unknown references are kept (`unmatched_reference`), not dropped. Reconciliation will surface them.

### Partial refund when the user has already spent the money

**Decision: we record the full refund and let the wallet go negative. A negative balance is a debt the user owes us.**

Why:
- The refund is not a request we can decline. The provider has *already* sent the money back to the card. If we refused or capped the refund in our ledger, our books would disagree with reality. The loss would still exist; it would just be hidden.
- Clamping the debit to the available balance would silently write off company money, and nobody would chase it.
- Recording it as a negative balance keeps the ledger true and balanced, and makes the debt visible (`status: "in_debt"`, event outcome `applied_refund_wallet_negative`).
- The "no negative balances" rule still holds for everything the *user* initiates. A wallet below zero can't send any transfer (balance < amount), and the next top-up automatically pays off the debt first.

Guards: cumulative refunds can never exceed the captured amount (`rejected_exceeds_captured_amount`), and each `refundId` is applied once.

In production I'd add: freezing outbound activity and alerting risk/ops when a refund creates debt (it is often a sign of fraud), a collections/write-off workflow, and possibly a separate `user_receivable` account if finance wants debt kept apart from the wallet.

### Reconciliation

`src/reconciliation.ts` takes our top-ups with `status = 'succeeded'` and `succeeded_at` within the UTC day, and compares them by `providerReference` with the report's `succeeded` payments. `succeeded_at` is the provider's `occurredAt`, so both sides use the same clock for day boundaries. Amounts are gross captured amounts; refunds would be reconciled against a separate refund report.

## What I'd change for production

- **PostgreSQL** with `SELECT ... FOR UPDATE` on the paying wallet (per-wallet locking instead of one global writer), in a managed cluster with backups. SQLite's single writer is correct but caps throughput.
- **Balance snapshots:** summing the ledger is O(entries). I'd keep a balance column on the account updated *in the same transaction* as each entry (or periodic checkpoints plus recent entries), and verify it against the ledger in a nightly job.
- **Multi-leg journal entries** (a transaction with N lines that must sum to zero), for fees, FX and splits. The current two-sided row is the special case with N = 2.
- **Money as `bigint`** end to end (`better-sqlite3`'s `safeIntegers`, `pg` `BIGINT` as strings) instead of capping at `Number.MAX_SAFE_INTEGER`.
- **Webhook hardening:** timestamped signatures (`t=...,v1=...`) with a 5-minute tolerance against replay; secret rotation with two active secrets; an IP allowlist; fetching the payment's state from the provider API before crediting, instead of trusting the event body.
- **A real queue** (e.g. SQS, or a Postgres `SKIP LOCKED` job table) instead of the in-process `setImmediate` worker plus sweep; dead-lettering and alerting on events stuck in `deferred`/`unmatched`.
- **Idempotency key expiry** (e.g. 24 h to 7 days) and keys scoped per authenticated client.
- **Auth:** the API trusts `fromUserId` from the body. In reality the payer comes from the authenticated session, with per-user rate limits.
- **Top-up creation** would call the provider's API *outside* the DB transaction, using the explicit `in_progress` idempotency pattern described above.
- **Reconciliation** run by a scheduler, its results stored, auto-retrieval of the provider report, and tolerance for timezone and cut-off differences (payments near midnight).
- **Observability:** structured logs with request and event ids, metrics on webhook lag and ledger invariants, and an alert if the sum of all balances ≠ 0.

## Layout

```
src/
  app.ts              Express routes and error mapping
  db.ts               schema, triggers, BEGIN IMMEDIATE helper
  ledger.ts           postEntry, balanceOf
  idempotency.ts      runIdempotent
  transfers.ts        POST /transfers
  topups.ts           POST /topups
  webhooks.ts         signature, inbox, EventProcessor (ordering, refunds)
  reconciliation.ts   daily comparison
  scripts/            seed, reconcile, sign-webhook
test/                 vitest + supertest; workers/ holds the multi-connection test worker
fixtures/             provider-report-2026-12-08.json
```
