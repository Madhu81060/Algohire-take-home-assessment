import express from 'express';
import cors from 'cors';
import {
  createServiceDb,
  OUTBOX_DDL,
  claimEventIdempotently,
  startEventConsumer,
  enqueueJob,
  correlationMiddleware,
  authMiddleware,
  requireRoles,
  EVENT_TYPES,
  newId,
  getVirtualNow,
} from '../../../packages/shared/src';

const PORT = Number(process.env.NOTIFICATION_SERVICE_PORT || 4006);
const db = createServiceDb('notification_service');

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      delivery_id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      phone TEXT NOT NULL,
      channel TEXT NOT NULL, -- SMS | WHATSAPP
      message TEXT NOT NULL,
      status TEXT NOT NULL, -- QUEUED | SENT | DELIVERED | SILENTLY_DROPPED | FAILED
      vendor_ref TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (notification_id, candidate_id, channel)
    );

    CREATE TABLE IF NOT EXISTS department_webhooks (
      delivery_id TEXT PRIMARY KEY,
      department_id TEXT NOT NULL,
      revision_number INTEGER NOT NULL,
      reason TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL, -- QUEUED | DELIVERED | RETRYING | DLQ
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      UNIQUE (department_id, revision_number)
    );
  `);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware('notification-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'notification-service' });
});

async function scheduleCandidateNotification(opts: {
  notificationId: string;
  candidateId: string;
  phone: string;
  channel: 'SMS' | 'WHATSAPP';
  message: string;
  correlationId: string;
  priority?: number;
}): Promise<boolean> {
  const nowIso = (await getVirtualNow()).toISOString();
  const deliveryId = `${opts.notificationId}:${opts.candidateId}:${opts.channel}`;

  const existing = await db.query(
    `SELECT delivery_id FROM notification_deliveries WHERE notification_id = $1 AND candidate_id = $2 AND channel = $3`,
    [opts.notificationId, opts.candidateId, opts.channel]
  );
  if (existing.rowCount > 0) return false; // Invariant 9 exact-once per channel!

  await db.query(
    `INSERT INTO notification_deliveries (delivery_id, notification_id, candidate_id, phone, channel, message, status, attempts, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'QUEUED',0,$7,$7)
     ON CONFLICT(notification_id, candidate_id, channel) DO NOTHING`,
    [deliveryId, opts.notificationId, opts.candidateId, opts.phone, opts.channel, opts.message, nowIso]
  );

  await enqueueJob({
    queue: 'notifications',
    jobId: `notif:${deliveryId}`,
    priority: opts.priority ?? 5,
    correlationId: opts.correlationId,
    payload: {
      deliveryId,
      notificationId: opts.notificationId,
      candidateId: opts.candidateId,
      phone: opts.phone,
      channel: opts.channel,
      message: opts.message,
    },
  });
  return true;
}

// Worker callbacks
app.post('/internal/notifications/update', async (req, res) => {
  const { deliveryId, status, vendorRef } = req.body as {
    deliveryId: string;
    status: string;
    vendorRef?: string;
  };
  const nowIso = (await getVirtualNow()).toISOString();
  await db.query(
    `UPDATE notification_deliveries SET status = $1, vendor_ref = COALESCE($2, vendor_ref), attempts = attempts + 1, updated_at = $3
     WHERE delivery_id = $4`,
    [status, vendorRef || null, nowIso, deliveryId]
  );
  res.json({ ok: true });
});

app.post('/internal/notifications/fallback-whatsapp', async (req, res) => {
  const { deliveryId, correlationId } = req.body as { deliveryId: string; correlationId: string };
  const rowRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM notification_deliveries WHERE delivery_id = $1`,
    [deliveryId]
  );
  if (rowRes.rowCount === 0) return res.status(404).json({ error: 'Delivery not found' });
  const r = rowRes.rows[0];
  const nowIso = (await getVirtualNow()).toISOString();

  await db.query(
    `UPDATE notification_deliveries SET status = 'SILENTLY_DROPPED', updated_at = $1 WHERE delivery_id = $2`,
    [nowIso, deliveryId]
  );

  const scheduled = await scheduleCandidateNotification({
    notificationId: String(r.notification_id),
    candidateId: String(r.candidate_id),
    phone: String(r.phone),
    channel: 'WHATSAPP',
    message: String(r.message),
    correlationId: correlationId || req.correlationId,
    priority: 2,
  });

  res.json({ ok: true, fallbackScheduled: scheduled });
});

app.get('/internal/notifications/pending-reconcile', async (_req, res) => {
  const rows = await db.query(
    `SELECT * FROM notification_deliveries WHERE channel = 'SMS' AND status = 'SENT' LIMIT 200`
  );
  res.json({ deliveries: rows.rows });
});

app.post('/internal/webhooks/update', async (req, res) => {
  const { deliveryId, status, lastError } = req.body as {
    deliveryId: string;
    status: string;
    lastError?: string;
  };
  const nowIso = (await getVirtualNow()).toISOString();
  await db.query(
    `UPDATE department_webhooks
     SET status = $1, attempts = attempts + 1, last_error = $2,
         delivered_at = CASE WHEN $1 = 'DELIVERED' THEN $3 ELSE delivered_at END
     WHERE delivery_id = $4`,
    [status, lastError || null, nowIso, deliveryId]
  );
  res.json({ ok: true });
});

// Trigger batch notification directly (useful for Scenario 13 stress tests!)
app.post('/notifications/broadcast', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const { notificationId, recipients, message } = req.body as {
    notificationId: string;
    recipients: Array<{ candidateId: string; phone: string }>;
    message: string;
  };
  let scheduled = 0;
  for (const r of recipients) {
    const ok = await scheduleCandidateNotification({
      notificationId,
      candidateId: r.candidateId,
      phone: r.phone,
      channel: 'SMS',
      message,
      correlationId: req.correlationId,
      priority: 5,
    });
    if (ok) scheduled += 1;
  }
  res.status(202).json({ notificationId, scheduled, totalRequested: recipients.length });
});

// Candidate inbox (Invariant 10 enforced)
app.get('/notifications/candidate/:candidateId', authMiddleware(true), async (req, res) => {
  const { candidateId } = req.params;
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10)' });
  }
  const rows = await db.query(
    `SELECT delivery_id, notification_id, channel, message, status, vendor_ref, created_at, updated_at
     FROM notification_deliveries WHERE candidate_id = $1 ORDER BY created_at DESC`,
    [candidateId]
  );
  res.json({ candidateId, notifications: rows.rows });
});

// Department webhook log
app.get('/notifications/departments', authMiddleware(true), requireRoles('ADMIN', 'DEPARTMENT'), async (req, res) => {
  if (req.user?.role === 'DEPARTMENT') {
    const rows = await db.query(
      `SELECT * FROM department_webhooks WHERE department_id = $1 ORDER BY created_at DESC`,
      [req.user.departmentId]
    );
    return res.json({ webhooks: rows.rows });
  }
  const rows = await db.query(`SELECT * FROM department_webhooks ORDER BY created_at DESC LIMIT 200`);
  res.json({ webhooks: rows.rows });
});

// Invariant 9 verifier endpoint
app.get('/invariants/notifications', async (req, res) => {
  const notifId = req.query.notificationId ? String(req.query.notificationId) : null;
  const dupes = await db.query(
    `SELECT notification_id, candidate_id, channel, COUNT(*) as cnt
     FROM notification_deliveries
     GROUP BY notification_id, candidate_id, channel
     HAVING COUNT(*) > 1`
  );

  const byStatus = notifId
    ? await db.query<{ channel: string; status: string; cnt: number }>(
        `SELECT channel, status, COUNT(*) as cnt FROM notification_deliveries WHERE notification_id = $1 GROUP BY channel, status`,
        [notifId]
      )
    : await db.query<{ channel: string; status: string; cnt: number }>(
        `SELECT channel, status, COUNT(*) as cnt FROM notification_deliveries GROUP BY channel, status`
      );

  const reachedCandidates = notifId
    ? await db.query<{ cnt: number }>(
        `SELECT COUNT(DISTINCT candidate_id) as cnt FROM notification_deliveries WHERE notification_id = $1 AND status = 'DELIVERED'`,
        [notifId]
      )
    : await db.query<{ cnt: number }>(
        `SELECT COUNT(DISTINCT candidate_id) as cnt FROM notification_deliveries WHERE status = 'DELIVERED'`
      );

  const totalCandidates = notifId
    ? await db.query<{ cnt: number }>(
        `SELECT COUNT(DISTINCT candidate_id) as cnt FROM notification_deliveries WHERE notification_id = $1`,
        [notifId]
      )
    : await db.query<{ cnt: number }>(
        `SELECT COUNT(DISTINCT candidate_id) as cnt FROM notification_deliveries`
      );

  res.json({
    invariant9NoDuplicatePerChannel: dupes.rowCount === 0,
    duplicateDeliveries: dupes.rows,
    totalUniqueCandidates: Number(totalCandidates.rows[0]?.cnt || 0),
    deliveredUniqueCandidates: Number(reachedCandidates.rows[0]?.cnt || 0),
    breakdown: byStatus.rows,
  });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`DELETE FROM notification_deliveries; DELETE FROM department_webhooks; DELETE FROM outbox_events; DELETE FROM processed_events;`);
  res.json({ ok: true });
});

async function start() {
  await initDb();

  startEventConsumer({
    consumerGroup: 'notification-service',
    eventTypes: [
      EVENT_TYPES.ADMIT_CARD_ISSUED,
      EVENT_TYPES.RESULT_PUBLISHED,
      EVENT_TYPES.RESULT_REVISION_PUBLISHED,
    ],
    handler: async (ev) => {
      let claimed = false;
      await db.transaction(async (tx) => {
        claimed = await claimEventIdempotently(tx, ev.eventId, 'notification-service');
      });
      if (!claimed) return;

      if (ev.eventType === EVENT_TYPES.ADMIT_CARD_ISSUED) {
        const p = ev.payload;
        const ver = Number(p.version || 1);
        // Send immediate SMS notification on reissues (centre cancellation or photo update — Scenario 3 & 5)
        if (ver > 1) {
          await scheduleCandidateNotification({
            notificationId: `ADMIT-REISSUE-V${ver}`,
            candidateId: String(p.candidateId),
            phone: String(p.phone || '+919999000000'),
            channel: 'SMS',
            message: `ParikshaHub Alert: Your Admit Card has been reissued (v${ver}) for Centre ${p.centreName} (${p.centreCode}), Shift ${p.shift}. Reason: ${p.reason}. Old card is now INVALID.`,
            correlationId: ev.correlationId,
            priority: 1,
          });
        }
      } else if (
        ev.eventType === EVENT_TYPES.RESULT_PUBLISHED ||
        ev.eventType === EVENT_TYPES.RESULT_REVISION_PUBLISHED
      ) {
        const p = ev.payload as unknown as {
          revisionNumber: number;
          reason: string;
          publishAt: string;
          entries: Array<{
            candidateId: string;
            fullName: string;
            phone: string;
            normalisedMarks: number;
            rank: number;
            selected: boolean;
            departmentId: string | null;
          }>;
        };

        const notifId = `RESULT-REV-${p.revisionNumber}`;
        const deptGroups = new Map<string, typeof p.entries>();

        for (const e of p.entries) {
          await scheduleCandidateNotification({
            notificationId: notifId,
            candidateId: e.candidateId,
            phone: e.phone || '+919999000000',
            channel: 'SMS',
            message: `ParikshaHub Result (Rev ${p.revisionNumber}): Marks ${e.normalisedMarks}, Rank #${e.rank}. ${
              e.selected ? `Provisionally selected for ${e.departmentId}.` : 'Check portal for full breakdown.'
            } (${p.reason})`,
            correlationId: ev.correlationId,
            priority: 5,
          });

          if (e.selected && e.departmentId) {
            const list = deptGroups.get(e.departmentId) || [];
            list.push(e);
            deptGroups.set(e.departmentId, list);
          }
        }

        // Notify all affected recruiting departments via signed webhooks (Scenario 14!)
        // On a revision > 1, notify all departments that currently or previously had selections (DEPT-01..DEPT-05)
        const targetDepts = new Set(deptGroups.keys());
        if (p.revisionNumber > 1) {
          const prevDepts = await db.query<{ department_id: string }>(`SELECT DISTINCT department_id FROM department_webhooks`);
          for (const d of prevDepts.rows) targetDepts.add(d.department_id);
        }

        const nowIso = (await getVirtualNow()).toISOString();
        for (const deptId of targetDepts) {
          const deliveryId = `WH-${deptId}-REV${p.revisionNumber}`;
          const payload = {
            departmentId: deptId,
            revisionNumber: p.revisionNumber,
            reason: p.reason,
            publishAt: p.publishAt,
            selectedCandidates: (deptGroups.get(deptId) || []).map((c) => ({
              candidateId: c.candidateId,
              fullName: c.fullName,
              rank: c.rank,
              normalisedMarks: c.normalisedMarks,
            })),
          };
          await db.query(
            `INSERT INTO department_webhooks (delivery_id, department_id, revision_number, reason, payload_json, status, attempts, created_at)
             VALUES ($1,$2,$3,$4,$5,'QUEUED',0,$6)
             ON CONFLICT(department_id, revision_number) DO NOTHING`,
            [deliveryId, deptId, p.revisionNumber, p.reason, JSON.stringify(payload), nowIso]
          );

          await enqueueJob({
            queue: 'webhooks',
            jobId: `wh:${deliveryId}`,
            priority: 2,
            maxAttempts: 20, // Long retry window so a department down for 24h still receives it!
            correlationId: ev.correlationId,
            payload: {
              deliveryId,
              departmentId: deptId,
              revisionNumber: p.revisionNumber,
              body: payload,
            },
          });
        }
      }
    },
  });

  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[notification-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[notification-service] fatal:', err);
  process.exit(1);
});
