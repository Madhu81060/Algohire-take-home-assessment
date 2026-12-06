import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import type { EventEnvelope, QueueJob, TraceSpan } from '../../../packages/shared/src';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (filename: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => {
      all: (...params: unknown[]) => Record<string, unknown>[];
      get: (...params: unknown[]) => Record<string, unknown> | undefined;
      run: (...params: unknown[]) => { changes: number; lastInsertRowid: number };
    };
  };
};

const PORT = Number(process.env.BROKER_PORT || 4099);
const DATA_DIR = process.env.PARIKSHA_DATA_DIR || path.resolve(process.cwd(), 'data', 'dbs');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'broker_local.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE NOT NULL,
    event_type TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    correlation_id TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    queue TEXT NOT NULL,
    job_id TEXT NOT NULL,
    priority INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    available_at INTEGER NOT NULL,
    lease_until INTEGER,
    worker_id TEXT,
    last_error TEXT,
    payload_json TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (queue, job_id)
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_poll ON jobs (queue, status, priority, available_at);

  CREATE TABLE IF NOT EXISTS traces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    service TEXT NOT NULL,
    operation TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER,
    metadata_json TEXT,
    timestamp TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_traces_corr ON traces (correlation_id);

  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT
  );
`);

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'broker-local' });
});

// Virtual Clock endpoints
app.get('/clock', (_req, res) => {
  const row = db.prepare(`SELECT v FROM meta WHERE k = 'virtual_clock_iso'`).get() as { v?: string } | undefined;
  if (row?.v) {
    return res.json({ now: row.v, virtual: true });
  }
  return res.json({ now: new Date().toISOString(), virtual: false });
});

app.post('/clock', (req, res) => {
  const { now } = req.body as { now: string | null };
  if (!now) {
    db.prepare(`DELETE FROM meta WHERE k = 'virtual_clock_iso'`).run();
    return res.json({ now: new Date().toISOString(), virtual: false });
  }
  db.prepare(`INSERT INTO meta (k, v) VALUES ('virtual_clock_iso', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(now);
  return res.json({ now, virtual: true });
});

// Event Broker endpoints (durable append-only log)
app.post('/events', (req, res) => {
  const env = req.body as EventEnvelope;
  try {
    db.prepare(
      `INSERT OR IGNORE INTO events (event_id, event_type, schema_version, correlation_id, envelope_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(env.eventId, env.eventType, env.schemaVersion ?? 1, env.correlationId, JSON.stringify(env), env.occurredAt);
    res.status(201).json({ ok: true, eventId: env.eventId });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.get('/events', (req, res) => {
  const sinceSeq = Number(req.query.sinceSeq || 0);
  const eventType = req.query.eventType ? String(req.query.eventType) : null;
  const limit = Math.min(5000, Number(req.query.limit || 500));

  const rows = eventType
    ? (db
        .prepare(
          `SELECT seq, envelope_json FROM events WHERE seq > ? AND event_type = ? ORDER BY seq ASC LIMIT ?`
        )
        .all(sinceSeq, eventType, limit) as Array<{ seq: number; envelope_json: string }>)
    : (db
        .prepare(`SELECT seq, envelope_json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
        .all(sinceSeq, limit) as Array<{ seq: number; envelope_json: string }>);

  const events = rows.map((r) => ({ seq: r.seq, envelope: JSON.parse(r.envelope_json) as EventEnvelope }));
  const nextSeq = events.length > 0 ? events[events.length - 1].seq : sinceSeq;
  res.json({ events, nextSeq });
});

// Priority Queue endpoints with lease reclamation and DLQ
app.post('/queues/:queue/enqueue', (req, res) => {
  const queue = req.params.queue;
  const job = req.body as QueueJob;
  db.prepare(
    `INSERT OR IGNORE INTO jobs (queue, job_id, priority, status, attempts, max_attempts, available_at, payload_json, correlation_id, created_at)
     VALUES (?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?)`
  ).run(
    queue,
    job.jobId,
    job.priority ?? 5,
    job.maxAttempts ?? 4,
    job.availableAt ?? Date.now(),
    JSON.stringify(job.payload),
    job.correlationId,
    job.createdAt || new Date().toISOString()
  );
  res.status(201).json(job);
});

app.post('/queues/:queue/lease', (req, res) => {
  const queue = req.params.queue;
  const { workerId, leaseMs = 15000 } = req.body as { workerId: string; leaseMs?: number };
  const now = Date.now();

  db.exec('BEGIN IMMEDIATE');
  try {
    // Reclaim expired leases from crashed/killed workers!
    db.prepare(
      `UPDATE jobs SET status = 'PENDING', worker_id = NULL, lease_until = NULL
       WHERE queue = ? AND status = 'PROCESSING' AND lease_until <= ?`
    ).run(queue, now);

    // Pick highest priority (lowest priority number), then earliest available_at
    const row = db
      .prepare(
        `SELECT * FROM jobs
         WHERE queue = ? AND status = 'PENDING' AND available_at <= ?
         ORDER BY priority ASC, available_at ASC, rowid ASC
         LIMIT 1`
      )
      .get(queue, now) as Record<string, unknown> | undefined;

    if (!row) {
      db.exec('COMMIT');
      return res.status(204).end();
    }

    const nextAttempts = Number(row.attempts) + 1;
    const leaseUntil = now + leaseMs;
    db.prepare(
      `UPDATE jobs SET status = 'PROCESSING', worker_id = ?, lease_until = ?, attempts = ?
       WHERE queue = ? AND job_id = ?`
    ).run(workerId, leaseUntil, nextAttempts, queue, row.job_id);

    db.exec('COMMIT');

    const job: QueueJob = {
      jobId: String(row.job_id),
      queue,
      priority: Number(row.priority),
      payload: JSON.parse(String(row.payload_json)),
      correlationId: String(row.correlation_id),
      attempts: nextAttempts,
      maxAttempts: Number(row.max_attempts),
      status: 'PROCESSING',
      availableAt: Number(row.available_at),
      leaseUntil,
      workerId,
      lastError: row.last_error ? String(row.last_error) : undefined,
      createdAt: String(row.created_at),
    };
    return res.json(job);
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: String(err) });
  }
});

app.post('/queues/:queue/:jobId/ack', (req, res) => {
  const { queue, jobId } = req.params;
  db.prepare(`UPDATE jobs SET status = 'COMPLETED', lease_until = NULL WHERE queue = ? AND job_id = ?`).run(
    queue,
    jobId
  );
  res.json({ ok: true });
});

app.post('/queues/:queue/:jobId/fail', (req, res) => {
  const { queue, jobId } = req.params;
  const { error, forceDlq = false } = req.body as { error: string; forceDlq?: boolean };
  const row = db.prepare(`SELECT attempts, max_attempts FROM jobs WHERE queue = ? AND job_id = ?`).get(queue, jobId) as
    | { attempts: number; max_attempts: number }
    | undefined;
  if (!row) return res.status(404).json({ error: 'Job not found' });

  if (forceDlq || row.attempts >= row.max_attempts) {
    db.prepare(`UPDATE jobs SET status = 'DLQ', last_error = ?, lease_until = NULL WHERE queue = ? AND job_id = ?`).run(
      error,
      queue,
      jobId
    );
    return res.json({ dlq: true });
  }

  const backoffMs = Math.min(15000, 200 * Math.pow(2, row.attempts));
  db.prepare(
    `UPDATE jobs SET status = 'PENDING', last_error = ?, available_at = ?, lease_until = NULL, worker_id = NULL
     WHERE queue = ? AND job_id = ?`
  ).run(error, Date.now() + backoffMs, queue, jobId);
  return res.json({ dlq: false, retryInMs: backoffMs });
});

app.get('/queues/stats', (_req, res) => {
  const rows = db
    .prepare(`SELECT queue, status, COUNT(*) as cnt FROM jobs GROUP BY queue, status`)
    .all() as Array<{ queue: string; status: string; cnt: number }>;
  const stats: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    if (!stats[r.queue]) stats[r.queue] = { PENDING: 0, PROCESSING: 0, COMPLETED: 0, DLQ: 0 };
    stats[r.queue][r.status] = r.cnt;
  }
  res.json(stats);
});

app.get('/queues/:queue/stats', (req, res) => {
  const rows = db
    .prepare(`SELECT status, COUNT(*) as cnt FROM jobs WHERE queue = ? GROUP BY status`)
    .all(req.params.queue) as Array<{ status: string; cnt: number }>;
  const stat: Record<string, number> = { PENDING: 0, PROCESSING: 0, COMPLETED: 0, DLQ: 0 };
  for (const r of rows) stat[r.status] = r.cnt;
  const dlqItems = db
    .prepare(`SELECT job_id, last_error, payload_json, created_at FROM jobs WHERE queue = ? AND status = 'DLQ' LIMIT 50`)
    .all(req.params.queue);
  res.json({ ...stat, dlqItems });
});

// Distributed Traces endpoints
app.post('/traces', (req, res) => {
  const span = req.body as TraceSpan;
  db.prepare(
    `INSERT INTO traces (trace_id, correlation_id, service, operation, status, duration_ms, metadata_json, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    span.traceId,
    span.correlationId,
    span.service,
    span.operation,
    span.status,
    span.durationMs ?? null,
    span.metadata ? JSON.stringify(span.metadata) : null,
    span.timestamp
  );
  res.status(201).json({ ok: true });
});

app.get('/traces/:correlationId', (req, res) => {
  const rows = db
    .prepare(`SELECT * FROM traces WHERE correlation_id = ? ORDER BY id ASC`)
    .all(req.params.correlationId) as Array<Record<string, unknown>>;
  res.json({
    correlationId: req.params.correlationId,
    spans: rows.map((r) => ({
      traceId: r.trace_id,
      service: r.service,
      operation: r.operation,
      status: r.status,
      durationMs: r.duration_ms,
      metadata: r.metadata_json ? JSON.parse(String(r.metadata_json)) : undefined,
      timestamp: r.timestamp,
    })),
  });
});

app.get('/traces', (_req, res) => {
  const rows = db
    .prepare(
      `SELECT correlation_id, MIN(timestamp) as started_at, COUNT(*) as span_count, GROUP_CONCAT(DISTINCT service) as services
       FROM traces GROUP BY correlation_id ORDER BY MAX(id) DESC LIMIT 40`
    )
    .all();
  res.json({ traces: rows });
});

app.post('/reset', (_req, res) => {
  db.exec(`DELETE FROM events; DELETE FROM jobs; DELETE FROM traces; DELETE FROM meta;`);
  res.json({ ok: true });
});

const HOST = process.env.BIND_HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`[broker-local] listening on http://${HOST}:${PORT}`);
});
