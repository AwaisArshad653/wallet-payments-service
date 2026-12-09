/**
 * Runs inside a worker thread with its OWN SQLite connection to a shared database file,
 * i.e. the same situation as several app instances (processes) behind a load balancer.
 * Waits on a shared barrier so every worker fires at the same instant.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { openDb } from '../../src/db.js';
import { transfer } from '../../src/transfers.js';

const { dbPath, barrier, jobs } = workerData as {
  dbPath: string;
  barrier: SharedArrayBuffer;
  jobs: Array<{ key: string; body: Record<string, unknown> }>;
};

const db = openDb(dbPath, { migrate: false });
const flag = new Int32Array(barrier);
parentPort!.postMessage({ ready: true });
Atomics.wait(flag, 0, 0); // block until the main thread releases everyone

const results = jobs.map((job) => {
  try {
    const r = transfer(db, job.key, job.body);
    return { status: r.status, body: JSON.stringify(r.body) };
  } catch (e) {
    return { status: 500, body: String((e as Error).message) };
  }
});
db.close();
parentPort!.postMessage({ results });
