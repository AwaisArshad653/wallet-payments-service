export const config = {
  port: Number(process.env.PORT ?? 3000),
  dbPath: process.env.DB_PATH ?? 'data/wallet.db',
  /** Test secret. In production this comes from a secret manager, never from the repo. */
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_test_5f2b8c1e9a7d4e3f',
};
