/**
 * Daily reconciliation.
 *
 *   npm run reconcile -- --date 2026-12-08 --report fixtures/provider-report-2026-12-08.json [--db data/demo.db]
 *
 * Prints the result as JSON. Exits 1 if there are discrepancies (so a cron job / CI step
 * can alert on it), 0 if everything matched.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { config } from '../config.js';
import { openDb } from '../db.js';
import { hasDiscrepancies, reconcile, type ProviderReport } from '../reconciliation.js';

const { values } = parseArgs({
  options: {
    date: { type: 'string' },
    report: { type: 'string' },
    db: { type: 'string', default: config.dbPath },
  },
});

if (!values.date || !values.report) {
  console.error('usage: npm run reconcile -- --date YYYY-MM-DD --report <provider-report.json> [--db <file>]');
  process.exit(2);
}

const report = JSON.parse(readFileSync(values.report, 'utf8')) as ProviderReport;
if (report.date && report.date !== values.date) {
  console.error(`report is for ${report.date}, not ${values.date}`);
  process.exit(2);
}

const db = openDb(values.db);
const result = reconcile(db, values.date, report);
db.close();

console.log(JSON.stringify(result, null, 2));
process.exit(hasDiscrepancies(result) ? 1 : 0);
