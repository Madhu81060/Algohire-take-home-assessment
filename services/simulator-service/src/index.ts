import express from 'express';
import cors from 'cors';
import {
  correlationMiddleware,
  verifyDepartmentWebhook,
  newId,
} from '../../../packages/shared/src';

const PORT = Number(process.env.SIMULATOR_SERVICE_PORT || 4007);

interface SimConfig {
  paymentTimeoutNext: boolean;
  paymentDuplicateCallback: boolean;
  paymentSecondCallbackDelayMs: number;
  paymentStatusQueryDisagree: boolean;
  smsRateLimitPerSec: number;
  smsSilentDropRate: number; // e.g. 0.02 (2%)
  smsDropEveryN: number; // Deterministic drop switch for repeatable tests (0 = use probabilistic)
  whatsappReceiptDelayMs: number;
  downDepartments: string[];
}

const config: SimConfig = {
  paymentTimeoutNext: false,
  paymentDuplicateCallback: false,
  paymentSecondCallbackDelayMs: 600,
  paymentStatusQueryDisagree: false,
  smsRateLimitPerSec: 100,
  smsSilentDropRate: 0.02,
  smsDropEveryN: 0,
  whatsappReceiptDelayMs: 120,
  downDepartments: [],
};

// Simulator state stores (inspectable by tests, scenario runner, and UI)
const paymentLedger = new Map<
  string,
  {
    paymentId: string;
    candidateId: string;
    idempotencyKey: string;
    gatewayRef: string;
    amountInr: number;
    status: string;
    chargeCount: number;
    callbacksSent: number;
  }
>();

const smsLog: Array<{
  vendorRef: string;
  candidateId: string;
  phone: string;
  message: string;
  acceptedAt: number;
  silentlyDropped: boolean;
  deliveryStatus: 'DELIVERED' | 'DROPPED_SILENTLY';
}> = [];

const whatsappLog: Array<{
  vendorRef: string;
  candidateId: string;
  phone: string;
  message: string;
  deliveredAt: number;
}> = [];

const departmentDeliveries: Array<{
  departmentId: string;
  deliveryId: string;
  timestamp: string;
  signatureValid: boolean;
  revisionNumber: number;
  reason: string;
  selectedCount: number;
  receivedAt: string;
  body: Record<string, unknown>;
}> = [];

// Token bucket state for SMS vendor (100/sec)
let smsWindowStart = Date.now();
let smsCountInWindow = 0;
let smsSequence = 0;

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware('simulator-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'simulator-service' });
});

app.get('/sim/config', (_req, res) => {
  res.json({ config });
});

app.post('/sim/config', (req, res) => {
  Object.assign(config, req.body);
  res.json({ config });
});

app.post('/sim/reset', (_req, res) => {
  paymentLedger.clear();
  smsLog.length = 0;
  whatsappLog.length = 0;
  departmentDeliveries.length = 0;
  smsSequence = 0;
  Object.assign(config, {
    paymentTimeoutNext: false,
    paymentDuplicateCallback: false,
    paymentSecondCallbackDelayMs: 600,
    paymentStatusQueryDisagree: false,
    smsRateLimitPerSec: 100,
    smsSilentDropRate: 0.02,
    smsDropEveryN: 0,
    whatsappReceiptDelayMs: 120,
    downDepartments: [],
  });
  res.json({ ok: true, config });
});

// ============================================================
// 1. PAYMENT GATEWAY SIMULATOR (Scenario 1 & Invariant 1)
// ============================================================
app.post('/payment/charge', async (req, res) => {
  const { paymentId, candidateId, amountInr, idempotencyKey, callbackUrl, eventVersion } = req.body as {
    paymentId: string;
    candidateId: string;
    amountInr: number;
    idempotencyKey: string;
    callbackUrl: string;
    eventVersion?: number;
  };

  let entry = paymentLedger.get(idempotencyKey);
  if (!entry) {
    entry = {
      paymentId,
      candidateId,
      idempotencyKey,
      gatewayRef: newId('GWREF'),
      amountInr,
      status: 'CAPTURED',
      chargeCount: 1, // Gateway idempotency key ensures card is only charged once!
      callbacksSent: 0,
    };
    paymentLedger.set(idempotencyKey, entry);
  }

  const sendCallback = async (cbSuffix: string) => {
    try {
      entry!.callbacksSent += 1;
      await fetch(callbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-correlation-id': req.correlationId },
        body: JSON.stringify({
          callbackId: `cb_${entry!.paymentId}_${cbSuffix}`,
          paymentId: entry!.paymentId,
          candidateId: entry!.candidateId,
          gatewayRef: entry!.gatewayRef,
          status: 'CAPTURED',
          eventVersion,
        }),
      });
    } catch {
      // Ignore network error in background callback
    }
  };

  if (config.paymentTimeoutNext) {
    config.paymentTimeoutNext = false;
    // Schedule 1st callback quickly, and duplicate 2nd callback delayed (simulating 1 hour late!)
    setTimeout(() => void sendCallback('1'), 150);
    if (config.paymentDuplicateCallback) {
      setTimeout(() => void sendCallback('2_late'), config.paymentSecondCallbackDelayMs);
    }
    return res.status(504).json({ error: 'Gateway Timeout (Simulated)', paymentId });
  }

  if (config.paymentDuplicateCallback) {
    setTimeout(() => void sendCallback('1'), 80);
    setTimeout(() => void sendCallback('2_late'), config.paymentSecondCallbackDelayMs);
  }

  return res.json({
    gatewayRef: entry.gatewayRef,
    status: entry.status,
    chargeCount: entry.chargeCount,
  });
});

app.get('/payment/status/:paymentId', (req, res) => {
  const entry = Array.from(paymentLedger.values()).find((e) => e.paymentId === req.params.paymentId);
  if (!entry) return res.status(404).json({ error: 'Unknown payment' });
  res.json({
    paymentId: entry.paymentId,
    gatewayRef: entry.gatewayRef,
    status: config.paymentStatusQueryDisagree ? 'PENDING' : entry.status,
    chargeCount: entry.chargeCount,
    callbacksSent: entry.callbacksSent,
  });
});

app.get('/sim/payments', (_req, res) => {
  res.json({ payments: Array.from(paymentLedger.values()) });
});

// ============================================================
// 2. SMS VENDOR SIMULATOR (100/sec rate limit + 2% silent drops — Scenario 13)
// ============================================================
app.post('/sim/sms/send', (req, res) => {
  const now = Date.now();
  if (now - smsWindowStart >= 1000) {
    smsWindowStart = now;
    smsCountInWindow = 0;
  }
  if (smsCountInWindow >= config.smsRateLimitPerSec) {
    return res.status(429).json({ error: 'SMS vendor rate limit exceeded (100 msg/sec)', retryAfterMs: 300 });
  }
  smsCountInWindow += 1;
  smsSequence += 1;

  const { candidateId, phone, message } = req.body as {
    candidateId: string;
    phone: string;
    message: string;
  };
  const vendorRef = newId('SMS');

  let dropped = false;
  if (config.smsDropEveryN > 0) {
    dropped = smsSequence % config.smsDropEveryN === 0;
  } else {
    dropped = Math.random() < config.smsSilentDropRate;
  }

  smsLog.push({
    vendorRef,
    candidateId,
    phone,
    message,
    acceptedAt: now,
    silentlyDropped: dropped,
    deliveryStatus: dropped ? 'DROPPED_SILENTLY' : 'DELIVERED',
  });

  // Notice: vendor ALWAYS responds 202 Accepted even when it silently drops!
  res.status(202).json({ accepted: true, vendorRef });
});

app.get('/sim/sms/status/:vendorRef', (req, res) => {
  const item = smsLog.find((s) => s.vendorRef === req.params.vendorRef);
  if (!item) return res.status(404).json({ error: 'Unknown SMS ref' });
  res.json({
    vendorRef: item.vendorRef,
    deliveryStatus: item.deliveryStatus,
    silentlyDropped: item.silentlyDropped,
  });
});

app.get('/sim/sms/logs', (_req, res) => {
  const dropped = smsLog.filter((s) => s.silentlyDropped).length;
  res.json({
    totalAccepted: smsLog.length,
    delivered: smsLog.length - dropped,
    silentlyDropped: dropped,
    recent: smsLog.slice(-50),
  });
});

// ============================================================
// 3. WHATSAPP VENDOR SIMULATOR (Reliable fallback — Scenario 13)
// ============================================================
app.post('/sim/whatsapp/send', async (req, res) => {
  const { candidateId, phone, message } = req.body as {
    candidateId: string;
    phone: string;
    message: string;
  };
  const vendorRef = newId('WA');
  whatsappLog.push({
    vendorRef,
    candidateId,
    phone,
    message,
    deliveredAt: Date.now() + config.whatsappReceiptDelayMs,
  });
  res.status(200).json({ delivered: true, vendorRef, receiptDelayMs: config.whatsappReceiptDelayMs });
});

app.get('/sim/whatsapp/logs', (_req, res) => {
  res.json({ totalDelivered: whatsappLog.length, recent: whatsappLog.slice(-50) });
});

// ============================================================
// 4. RECRUITING DEPARTMENT WEBHOOK ENDPOINTS (40 Depts, HMAC-SHA256 + Downtime Switch — Scenario 14)
// ============================================================
app.post('/sim/departments/:deptId/webhook', (req, res) => {
  const { deptId } = req.params;
  if (config.downDepartments.includes(deptId)) {
    return res.status(503).json({
      error: `Department ${deptId} endpoint is temporarily down (simulated 24h outage)`,
    });
  }

  const signature = req.header('x-pariksha-signature') || '';
  const timestamp = req.header('x-pariksha-timestamp') || '';
  const deliveryId = req.header('x-pariksha-delivery-id') || '';
  const rawBody = JSON.stringify(req.body);

  const valid = verifyDepartmentWebhook(rawBody, timestamp, deliveryId, signature);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid HMAC-SHA256 webhook signature' });
  }

  // Deduplicate on department side by deliveryId
  const already = departmentDeliveries.find((d) => d.deliveryId === deliveryId);
  if (!already) {
    const body = req.body as {
      revisionNumber?: number;
      reason?: string;
      selectedCandidates?: unknown[];
    };
    departmentDeliveries.push({
      departmentId: deptId,
      deliveryId,
      timestamp,
      signatureValid: true,
      revisionNumber: Number(body.revisionNumber || 1),
      reason: String(body.reason || ''),
      selectedCount: Array.isArray(body.selectedCandidates) ? body.selectedCandidates.length : 0,
      receivedAt: new Date().toISOString(),
      body: req.body as Record<string, unknown>,
    });
  }

  res.status(200).json({ ok: true, verified: true, departmentId: deptId, deliveryId });
});

app.get('/sim/departments/deliveries', (req, res) => {
  const deptId = req.query.departmentId ? String(req.query.departmentId) : null;
  const list = deptId
    ? departmentDeliveries.filter((d) => d.departmentId === deptId)
    : departmentDeliveries;
  res.json({ downDepartments: config.downDepartments, deliveries: list });
});

const HOST = process.env.BIND_HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`[simulator-service] listening on http://${HOST}:${PORT}`);
});
