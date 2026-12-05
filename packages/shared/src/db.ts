import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { newId } from './crypto';
import type { EventEnvelope } from './events';

// Node 22.5+/26 built-in SQLite for isolated per-service local databases (zero native build step)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (filename: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => {
      all: (...params: unknown[]) => Record<string, unknown>[];
      get: (...params: unknown[]) => Record<string, unknown> | undefined;
      run: (...params: unknown[]) => { changes: number; lastInsertRowid: number };
    };
    close: () => void;
  };
};

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  driver: 'postgres' | 'local';
  serviceName: string;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Converts Postgres $1, $2 placeholders to SQLite ? placeholders, expanding repeated indices if needed.
 */
function adaptSqlForSqlite(sql: string, params: unknown[] = []): { sql: string; params: unknown[] } {
  const bound: unknown[] = [];
  const adapted = sql
    .replace(/\$(\d+)/g, (_, idxStr) => {
      const idx = Number(idxStr) - 1;
      const val = params[idx];
      bound.push(val === undefined ? null : typeof val === 'boolean' ? (val ? 1 : 0) : val);
      return '?';
    })
    .replace(/NOW\(\)/gi, "datetime('now')")
    .replace(/TIMESTAMPTZ/gi, 'TEXT')
    .replace(/JSONB/gi, 'TEXT')
    .replace(/DOUBLE PRECISION/gi, 'REAL')
    .replace(/BOOLEAN/gi, 'INTEGER');
  return { sql: adapted, params: bound };
}

export function createServiceDb(serviceName: string): DbClient {
  const driver = process.env.STORAGE_DRIVER === 'postgres' ? 'postgres' : 'local';

  if (driver === 'postgres') {
    const schema = serviceName.replace(/[^a-z0-9_]/gi, '_').toLowerCase();
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL || 'postgresql://pariksha:pariksha_secret@127.0.0.1:5432/parikshahub',
      max: 20,
    });

    const wrapClient = (runner: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> }): DbClient => ({
      driver: 'postgres',
      serviceName,
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
        const res = await runner.query(sql, params);
        return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
      },
      async exec(sql: string) {
        await runner.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"; SET search_path TO "${schema}";`);
        await runner.query(sql);
      },
      async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query(`SET search_path TO "${schema}"`);
          await client.query('BEGIN');
          const result = await fn(wrapClient(client));
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    });

    const db = wrapClient({
      async query(sql: string, params?: unknown[]) {
        const client = await pool.connect();
        try {
          await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
          await client.query(`SET search_path TO "${schema}"`);
          return await client.query(sql, params);
        } finally {
          client.release();
        }
      },
    });
    return db;
  }

  // Local mode: each service gets its own isolated SQLite database file (no cross-service DB reads!)
  const dataDir = process.env.PARIKSHA_DATA_DIR || path.resolve(process.cwd(), 'data', 'dbs');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, `${serviceName}.db`);
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');

  const client: DbClient = {
    driver: 'local',
    serviceName,
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const adapted = adaptSqlForSqlite(sql, params);
      const trimmed = adapted.sql.trim().toUpperCase();
      const stmt = sqlite.prepare(adapted.sql);
      if (trimmed.startsWith('SELECT') || trimmed.includes('RETURNING')) {
        const rows = stmt.all(...adapted.params) as T[];
        return { rows, rowCount: rows.length };
      }
      const res = stmt.run(...adapted.params);
      return { rows: [], rowCount: res.changes };
    },
    async exec(sql: string) {
      const adapted = adaptSqlForSqlite(sql, []);
      sqlite.exec(adapted.sql);
    },
    async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(client);
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async close() {
      sqlite.close();
    },
  };
  return client;
}

/**
 * Transactional Outbox DDL & helper: guarantees a service's state and the events it announces
 * NEVER disagree, even if the service crashes between committing state and publishing to the broker.
 */
export const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  aggregate_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT NOT NULL,
  consumer_group TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (event_id, consumer_group)
);
`;

export async function insertOutboxEvent(
  tx: DbClient,
  producer: string,
  event: Omit<EventEnvelope, 'eventId' | 'occurredAt' | 'producer'> & { eventId?: string; occurredAt?: string }
): Promise<EventEnvelope> {
  const envelope: EventEnvelope = {
    eventId: event.eventId || newId('evt'),
    eventType: event.eventType,
    schemaVersion: event.schemaVersion ?? 1,
    occurredAt: event.occurredAt || new Date().toISOString(),
    producer,
    correlationId: event.correlationId,
    aggregateId: event.aggregateId,
    payload: event.payload,
  };
  await tx.query(
    `INSERT INTO outbox_events (event_id, event_type, schema_version, aggregate_id, correlation_id, payload, published, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`,
    [
      envelope.eventId,
      envelope.eventType,
      envelope.schemaVersion,
      envelope.aggregateId,
      envelope.correlationId,
      JSON.stringify(envelope),
      envelope.occurredAt,
    ]
  );
  return envelope;
}

export async function claimEventIdempotently(
  tx: DbClient,
  eventId: string,
  consumerGroup: string
): Promise<boolean> {
  const existing = await tx.query(
    `SELECT event_id FROM processed_events WHERE event_id = $1 AND consumer_group = $2`,
    [eventId, consumerGroup]
  );
  if (existing.rowCount > 0) return false;
  await tx.query(
    `INSERT INTO processed_events (event_id, consumer_group, processed_at) VALUES ($1, $2, $3)`,
    [eventId, consumerGroup, new Date().toISOString()]
  );
  return true;
}
