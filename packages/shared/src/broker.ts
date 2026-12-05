import Redis from 'ioredis';
import { newId } from './crypto';
import type { EventEnvelope } from './events';
import type { DbClient } from './db';
import { recordTrace } from './tracing';

const BROKER_DRIVER = process.env.BROKER_DRIVER || 'local';
const LOCAL_BROKER_URL = process.env.LOCAL_BROKER_URL || 'http://127.0.0.1:4099';

export interface QueueJob<T = Record<string, unknown>> {
  jobId: string;
  queue: string;
  priority: number; // Lower number = higher priority (1 = URGENT, 5 = NORMAL, 10 = BULK)
  payload: T;
  correlationId: string;
  attempts: number;
  maxAttempts: number;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'DLQ';
  availableAt: number;
  leaseUntil?: number;
  workerId?: string;
  lastError?: string;
  createdAt: string;
}

let redis: Redis | null = null;
function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 3,
    });
  }
  return redis;
}

export async function publishEvent(envelope: EventEnvelope): Promise<void> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    await r.xadd(
      'pariksha:events',
      '*',
      'eventId',
      envelope.eventId,
      'eventType',
      envelope.eventType,
      'schemaVersion',
      String(envelope.schemaVersion),
      'correlationId',
      envelope.correlationId,
      'data',
      JSON.stringify(envelope)
    );
  } else {
    const res = await fetch(`${LOCAL_BROKER_URL}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    });
    if (!res.ok) {
      throw new Error(`Broker publish failed: ${res.status}`);
    }
  }
  void recordTrace({
    correlationId: envelope.correlationId,
    service: envelope.producer,
    operation: `EVENT_PUBLISHED:${envelope.eventType}:v${envelope.schemaVersion}`,
    status: 'OK',
    metadata: { eventId: envelope.eventId, aggregateId: envelope.aggregateId },
  });
}

export async function fetchEvents(params: {
  sinceSeq?: number;
  eventType?: string;
  limit?: number;
} = {}): Promise<{ events: Array<{ seq: number; envelope: EventEnvelope }>; nextSeq: number }> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    const entries = await r.xrange('pariksha:events', '-', '+', 'COUNT', params.limit || 2000);
    const events: Array<{ seq: number; envelope: EventEnvelope }> = [];
    let seq = 0;
    for (const [, fields] of entries) {
      seq += 1;
      if (params.sinceSeq && seq <= params.sinceSeq) continue;
      const dataIdx = fields.indexOf('data');
      if (dataIdx >= 0 && fields[dataIdx + 1]) {
        const envelope = JSON.parse(fields[dataIdx + 1]) as EventEnvelope;
        if (!params.eventType || envelope.eventType === params.eventType) {
          events.push({ seq, envelope });
        }
      }
    }
    return { events, nextSeq: seq };
  }

  const qs = new URLSearchParams();
  if (params.sinceSeq !== undefined) qs.set('sinceSeq', String(params.sinceSeq));
  if (params.eventType) qs.set('eventType', params.eventType);
  if (params.limit) qs.set('limit', String(params.limit));
  const res = await fetch(`${LOCAL_BROKER_URL}/events?${qs.toString()}`);
  if (!res.ok) throw new Error(`Failed to fetch events: ${res.status}`);
  return (await res.json()) as { events: Array<{ seq: number; envelope: EventEnvelope }>; nextSeq: number };
}

/**
 * Enqueue a job with priority (1 = URGENT, 5 = NORMAL, 10 = BULK) and idempotency key.
 */
export async function enqueueJob<T extends Record<string, unknown>>(opts: {
  queue: string;
  payload: T;
  correlationId: string;
  priority?: number;
  jobId?: string;
  maxAttempts?: number;
  delayMs?: number;
}): Promise<QueueJob<T>> {
  const job: QueueJob<T> = {
    jobId: opts.jobId || newId('job'),
    queue: opts.queue,
    priority: opts.priority ?? 5,
    payload: opts.payload,
    correlationId: opts.correlationId,
    attempts: 0,
    maxAttempts: opts.maxAttempts ?? 4,
    status: 'PENDING',
    availableAt: Date.now() + (opts.delayMs || 0),
    createdAt: new Date().toISOString(),
  };

  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    const key = `pariksha:job:${job.queue}:${job.jobId}`;
    const created = await r.set(key, JSON.stringify(job), 'NX');
    if (created) {
      // Score combines priority bucket and timestamp so urgent jobs always jump ahead of bulk jobs
      const score = job.priority * 1e13 + job.availableAt;
      await r.zadd(`pariksha:q:${job.queue}`, score, job.jobId);
    }
    return job;
  }

  const res = await fetch(`${LOCAL_BROKER_URL}/queues/${encodeURIComponent(job.queue)}/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(job),
  });
  if (!res.ok) throw new Error(`Enqueue failed: ${res.status}`);
  return (await res.json()) as QueueJob<T>;
}

export async function leaseNextJob<T = Record<string, unknown>>(
  queue: string,
  workerId: string,
  leaseMs = 15000
): Promise<QueueJob<T> | null> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    // Reclaim expired leases first
    const processingKey = `pariksha:proc:${queue}`;
    const expiredIds = await r.zrangebyscore(processingKey, '-inf', String(Date.now()), 'LIMIT', 0, 10);
    for (const id of expiredIds) {
      const raw = await r.get(`pariksha:job:${queue}:${id}`);
      await r.zrem(processingKey, id);
      if (raw) {
        const j = JSON.parse(raw) as QueueJob<T>;
        j.status = 'PENDING';
        j.workerId = undefined;
        await r.set(`pariksha:job:${queue}:${id}`, JSON.stringify(j));
        await r.zadd(`pariksha:q:${queue}`, j.priority * 1e13 + Date.now(), id);
      }
    }

    const candidates = await r.zrange(`pariksha:q:${queue}`, 0, 10);
    const now = Date.now();
    for (const id of candidates) {
      const raw = await r.get(`pariksha:job:${queue}:${id}`);
      if (!raw) {
        await r.zrem(`pariksha:q:${queue}`, id);
        continue;
      }
      const job = JSON.parse(raw) as QueueJob<T>;
      if (job.availableAt > now) continue;
      const removed = await r.zrem(`pariksha:q:${queue}`, id);
      if (removed === 1) {
        job.status = 'PROCESSING';
        job.workerId = workerId;
        job.attempts += 1;
        job.leaseUntil = now + leaseMs;
        await r.set(`pariksha:job:${queue}:${id}`, JSON.stringify(job));
        await r.zadd(processingKey, job.leaseUntil, id);
        return job;
      }
    }
    return null;
  }

  const res = await fetch(`${LOCAL_BROKER_URL}/queues/${encodeURIComponent(queue)}/lease`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workerId, leaseMs }),
  });
  if (res.status === 204) return null;
  if (!res.ok) return null;
  return (await res.json()) as QueueJob<T>;
}

export async function ackJob(queue: string, jobId: string): Promise<void> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    await r.zrem(`pariksha:proc:${queue}`, jobId);
    const raw = await r.get(`pariksha:job:${queue}:${jobId}`);
    if (raw) {
      const job = JSON.parse(raw) as QueueJob;
      job.status = 'COMPLETED';
      await r.set(`pariksha:job:${queue}:${jobId}`, JSON.stringify(job));
    }
    return;
  }
  await fetch(`${LOCAL_BROKER_URL}/queues/${encodeURIComponent(queue)}/${encodeURIComponent(jobId)}/ack`, {
    method: 'POST',
  });
}

export async function failJob(queue: string, jobId: string, error: string, forceDlq = false): Promise<{ dlq: boolean }> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    await r.zrem(`pariksha:proc:${queue}`, jobId);
    const raw = await r.get(`pariksha:job:${queue}:${jobId}`);
    if (!raw) return { dlq: false };
    const job = JSON.parse(raw) as QueueJob;
    job.lastError = error;
    if (forceDlq || job.attempts >= job.maxAttempts) {
      job.status = 'DLQ';
      await r.set(`pariksha:job:${queue}:${jobId}`, JSON.stringify(job));
      await r.rpush(`pariksha:dlq:${queue}`, JSON.stringify(job));
      return { dlq: true };
    }
    const backoffMs = Math.min(30000, 300 * Math.pow(2, job.attempts));
    job.status = 'PENDING';
    job.availableAt = Date.now() + backoffMs;
    await r.set(`pariksha:job:${queue}:${jobId}`, JSON.stringify(job));
    await r.zadd(`pariksha:q:${queue}`, job.priority * 1e13 + job.availableAt, jobId);
    return { dlq: false };
  }

  const res = await fetch(
    `${LOCAL_BROKER_URL}/queues/${encodeURIComponent(queue)}/${encodeURIComponent(jobId)}/fail`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error, forceDlq }),
    }
  );
  return (await res.json()) as { dlq: boolean };
}

export async function getQueueStats(queue?: string): Promise<Record<string, unknown>> {
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    const targetQueues = queue ? [queue] : ['admitcard', 'scoring', 'notifications', 'webhooks'];
    const result: Record<string, unknown> = {};
    for (const q of targetQueues) {
      result[q] = {
        pending: await r.zcard(`pariksha:q:${q}`),
        processing: await r.zcard(`pariksha:proc:${q}`),
        dlq: await r.llen(`pariksha:dlq:${q}`),
      };
    }
    return result;
  }
  const url = queue
    ? `${LOCAL_BROKER_URL}/queues/${encodeURIComponent(queue)}/stats`
    : `${LOCAL_BROKER_URL}/queues/stats`;
  const res = await fetch(url);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * Outbox Relay loop: reliably publishes uncommitted outbox rows from a service's DB to the event broker.
 */
export function startOutboxRelay(db: DbClient, intervalMs = 250): NodeJS.Timeout {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const pending = await db.query<{ event_id: string; payload: string }>(
        `SELECT event_id, payload FROM outbox_events WHERE published = 0 ORDER BY created_at ASC LIMIT 50`
      );
      for (const row of pending.rows) {
        const envelope = JSON.parse(row.payload) as EventEnvelope;
        await publishEvent(envelope);
        await db.query(
          `UPDATE outbox_events SET published = 1, published_at = $1 WHERE event_id = $2`,
          [new Date().toISOString(), row.event_id]
        );
      }
    } catch {
      // Retry next tick
    } finally {
      busy = false;
    }
  }, intervalMs);
}

/**
 * Background event consumer loop with durable sequence tracking.
 */
export function startEventConsumer(opts: {
  consumerGroup: string;
  eventTypes?: string[];
  handler: (envelope: EventEnvelope) => Promise<void>;
  intervalMs?: number;
}): NodeJS.Timeout {
  let cursor = 0;
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const batch = await fetchEvents({ sinceSeq: cursor, limit: 200 });
      for (const item of batch.events) {
        if (!opts.eventTypes || opts.eventTypes.includes(item.envelope.eventType)) {
          await opts.handler(item.envelope);
        }
        cursor = Math.max(cursor, item.seq);
      }
    } catch {
      // Retry next tick
    } finally {
      busy = false;
    }
  }, opts.intervalMs ?? 300);
}
