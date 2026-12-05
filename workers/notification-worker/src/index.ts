import os from 'node:os';
import {
  leaseNextJob,
  ackJob,
  failJob,
  signDepartmentWebhook,
  recordTrace,
} from '../../../packages/shared/src';

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4006';
const SIMULATOR_SERVICE_URL = process.env.SIMULATOR_SERVICE_URL || 'http://127.0.0.1:4007';
const WORKER_ID = process.env.WORKER_ID || `notification-worker-${os.hostname()}-${process.pid}`;

interface NotificationJobPayload {
  deliveryId: string;
  notificationId: string;
  candidateId: string;
  phone: string;
  channel: 'SMS' | 'WHATSAPP';
  message: string;
}

interface WebhookJobPayload {
  deliveryId: string;
  departmentId: string;
  revisionNumber: number;
  body: Record<string, unknown>;
}

async function updateNotificationStatus(deliveryId: string, status: string, vendorRef?: string) {
  await fetch(`${NOTIFICATION_SERVICE_URL}/internal/notifications/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-service': 'parikshahub-internal' },
    body: JSON.stringify({ deliveryId, status, vendorRef }),
  });
}

async function processNotificationJob(job: { jobId: string; correlationId: string; payload: NotificationJobPayload }) {
  const p = job.payload;
  const started = Date.now();

  if (p.channel === 'SMS') {
    const res = await fetch(`${SIMULATOR_SERVICE_URL}/sim/sms/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': job.correlationId },
      body: JSON.stringify({ candidateId: p.candidateId, phone: p.phone, message: p.message }),
    });

    if (res.status === 429) {
      // Back-pressure! Vendor is rate-limited (100/sec): requeue with backoff, NEVER drop!
      throw new Error('SMS vendor 429 rate limit — applying back-pressure');
    }
    if (!res.ok) {
      throw new Error(`SMS vendor error ${res.status}`);
    }
    const data = (await res.json()) as { vendorRef: string };
    await updateNotificationStatus(p.deliveryId, 'SENT', data.vendorRef);
    await ackJob('notifications', job.jobId);
  } else {
    // WHATSAPP reliable fallback channel
    const res = await fetch(`${SIMULATOR_SERVICE_URL}/sim/whatsapp/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': job.correlationId },
      body: JSON.stringify({ candidateId: p.candidateId, phone: p.phone, message: p.message }),
    });
    if (!res.ok) throw new Error(`WhatsApp vendor error ${res.status}`);
    const data = (await res.json()) as { vendorRef: string };
    await updateNotificationStatus(p.deliveryId, 'DELIVERED', data.vendorRef);
    await ackJob('notifications', job.jobId);
  }

  void recordTrace({
    correlationId: job.correlationId,
    service: WORKER_ID,
    operation: `NOTIFICATION_${p.channel}:${p.candidateId}`,
    status: 'OK',
    durationMs: Date.now() - started,
    metadata: { deliveryId: p.deliveryId, channel: p.channel },
  });
}

async function processWebhookJob(job: { jobId: string; correlationId: string; payload: WebhookJobPayload }) {
  const p = job.payload;
  const started = Date.now();
  const timestamp = new Date().toISOString();
  const rawBody = JSON.stringify(p.body);
  const signature = signDepartmentWebhook(rawBody, timestamp, p.deliveryId);

  const res = await fetch(`${SIMULATOR_SERVICE_URL}/sim/departments/${encodeURIComponent(p.departmentId)}/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': job.correlationId,
      'x-pariksha-signature': signature,
      'x-pariksha-timestamp': timestamp,
      'x-pariksha-delivery-id': p.deliveryId,
    },
    body: rawBody,
  });

  if (!res.ok) {
    const errText = `Department ${p.departmentId} returned HTTP ${res.status}`;
    await fetch(`${NOTIFICATION_SERVICE_URL}/internal/webhooks/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-service': 'parikshahub-internal' },
      body: JSON.stringify({ deliveryId: p.deliveryId, status: 'RETRYING', lastError: errText }),
    });
    throw new Error(errText);
  }

  await fetch(`${NOTIFICATION_SERVICE_URL}/internal/webhooks/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-service': 'parikshahub-internal' },
    body: JSON.stringify({ deliveryId: p.deliveryId, status: 'DELIVERED' }),
  });
  await ackJob('webhooks', job.jobId);

  void recordTrace({
    correlationId: job.correlationId,
    service: WORKER_ID,
    operation: `DEPT_WEBHOOK_DELIVERED:${p.departmentId}:REV${p.revisionNumber}`,
    status: 'OK',
    durationMs: Date.now() - started,
    metadata: { deliveryId: p.deliveryId, departmentId: p.departmentId },
  });
}

/**
 * Scenario 13: Silent-drop detector & WhatsApp fallback reconciler!
 * Periodically inspects SENT SMS deliveries against the SMS vendor's reconciliation endpoint.
 * Any silently dropped SMS is marked SILENTLY_DROPPED and routed to WhatsApp (zero duplicate SMS!).
 */
async function reconcileSilentSmsDrops() {
  try {
    const res = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/notifications/pending-reconcile`, {
      headers: { 'x-internal-service': 'parikshahub-internal' },
    });
    if (!res.ok) return;
    const data = (await res.json()) as {
      deliveries: Array<{ delivery_id: string; vendor_ref: string; candidate_id: string }>;
    };

    for (const d of data.deliveries) {
      if (!d.vendor_ref) continue;
      const stRes = await fetch(`${SIMULATOR_SERVICE_URL}/sim/sms/status/${encodeURIComponent(d.vendor_ref)}`);
      if (!stRes.ok) continue;
      const st = (await stRes.json()) as { deliveryStatus: string; silentlyDropped: boolean };
      if (st.silentlyDropped) {
        await fetch(`${NOTIFICATION_SERVICE_URL}/internal/notifications/fallback-whatsapp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-service': 'parikshahub-internal' },
          body: JSON.stringify({ deliveryId: d.delivery_id, correlationId: `reconcile-${d.delivery_id}` }),
        });
      } else if (st.deliveryStatus === 'DELIVERED') {
        await updateNotificationStatus(d.delivery_id, 'DELIVERED', d.vendor_ref);
      }
    }
  } catch {
    // Ignore transient errors
  }
}

async function runLoop() {
  console.log(`[${WORKER_ID}] started (SMS + WhatsApp + Silent-Drop Reconciler + Signed Department Webhooks)`);
  setInterval(() => void reconcileSilentSmsDrops(), 400);

  while (true) {
    let didWork = false;
    try {
      const notifJob = await leaseNextJob<NotificationJobPayload>('notifications', WORKER_ID, 8000);
      if (notifJob) {
        didWork = true;
        try {
          await processNotificationJob(notifJob);
        } catch (err) {
          await failJob('notifications', notifJob.jobId, String(err), false);
        }
      }

      const whJob = await leaseNextJob<WebhookJobPayload>('webhooks', WORKER_ID, 8000);
      if (whJob) {
        didWork = true;
        try {
          await processWebhookJob(whJob);
        } catch (err) {
          await failJob('webhooks', whJob.jobId, String(err), false);
        }
      }
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!didWork) {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

runLoop().catch((err) => {
  console.error(`[${WORKER_ID}] fatal:`, err);
  process.exit(1);
});
