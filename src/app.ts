import express, { type NextFunction, type Request, type Response } from 'express';
import type { DB } from './db.js';
import { AppError } from './errors.js';
import type { IdempotentResult } from './idempotency.js';
import { createTopup, getTopupById, topupView, type TopupOptions } from './topups.js';
import { transfer } from './transfers.js';
import { createUser, getWalletView } from './users.js';
import { asObject, requireCurrency } from './validation.js';
import { EventProcessor, parseEvent, recordEvent, SIGNATURE_HEADER, verifySignature } from './webhooks.js';

export interface AppDeps {
  db: DB;
  webhookSecret: string;
  processor: EventProcessor;
  topupOptions?: TopupOptions;
}

function sendIdempotent(res: Response, result: IdempotentResult): void {
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}

export function createApp({ db, webhookSecret, processor, topupOptions }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');

  // The webhook route needs the exact raw bytes for the HMAC, so it is registered
  // before (and instead of) the JSON parser.
  app.post('/webhooks/provider', express.raw({ type: '*/*', limit: '64kb' }), (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifySignature(webhookSecret, raw, req.header(SIGNATURE_HEADER))) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
    }
    const event = parseEvent(raw);
    // Only a single-row insert happens before we answer; the money movement is done by
    // the processor after the response, so the provider always gets a fast 200.
    const isNew = recordEvent(db, event);
    res.status(200).json({ received: true, duplicate: !isNew });
    if (isNew) processor.schedule(event.providerReference);
  });

  app.use(express.json({ limit: '16kb' }));

  app.post('/users', (req, res) => {
    const currency = requireCurrency(asObject(req.body));
    res.status(201).json(createUser(db, currency));
  });

  app.get('/users/:userId/wallet', (req, res) => {
    res.json(getWalletView(db, req.params.userId));
  });

  app.post('/transfers', (req, res) => {
    sendIdempotent(res, transfer(db, req.header('Idempotency-Key'), req.body));
  });

  app.post('/topups', (req, res) => {
    sendIdempotent(res, createTopup(db, req.header('Idempotency-Key'), req.body, topupOptions));
  });

  app.get('/topups/:id', (req, res) => {
    const t = getTopupById(db, req.params.id);
    if (!t) throw new AppError(404, 'TOPUP_NOT_FOUND', `Top-up ${req.params.id} not found`);
    res.json(topupView(t));
  });

  app.get('/', (_req, res) => {
    res.json({
      service: 'wallet-payments-service',
      docs: 'See README.md for request bodies, error codes and design notes.',
      endpoints: [
        { method: 'GET', path: '/health', description: 'Liveness check' },
        { method: 'POST', path: '/users', body: '{ currency: "NGN" | "USD" }', description: 'Create a user and their wallet' },
        { method: 'GET', path: '/users/:userId/wallet', description: 'Balance (derived from the ledger) and recent entries' },
        {
          method: 'POST',
          path: '/transfers',
          headers: 'Idempotency-Key',
          body: '{ fromUserId, toUserId, amountMinor, currency }',
          description: 'Move money between two wallets in the same currency',
        },
        {
          method: 'POST',
          path: '/topups',
          headers: 'Idempotency-Key',
          body: '{ userId, amountMinor, currency }',
          description: 'Create a pending top-up with a provider reference',
        },
        { method: 'GET', path: '/topups/:id', description: 'Top-up status and refunded amount' },
        {
          method: 'POST',
          path: '/webhooks/provider',
          headers: 'X-Provider-Signature (hex HMAC-SHA256 of the raw body)',
          description: 'Provider events: payment.succeeded, payment.failed, payment.refunded',
        },
      ],
    });
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json(err.toBody());
      return;
    }
    const e = err as { type?: string; code?: string; status?: number };
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json(new AppError(400, 'VALIDATION_ERROR', 'Body is not valid JSON').toBody());
      return;
    }
    if (e?.type === 'entity.too.large') {
      res.status(413).json(new AppError(413, 'VALIDATION_ERROR', 'Body too large').toBody());
      return;
    }
    if (e?.code === 'SQLITE_BUSY') {
      // Lock wait exceeded busy_timeout. Nothing was committed; safe to retry with the same key.
      res.set('Retry-After', '1');
      res.status(503).json(new AppError(503, 'BUSY_RETRY', 'Service busy, retry with the same Idempotency-Key').toBody());
      return;
    }
    console.error(err);
    res.status(500).json(new AppError(500, 'INTERNAL_ERROR', 'Internal error').toBody());
  });

  return app;
}
