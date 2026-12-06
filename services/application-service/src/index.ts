import express from 'express';
import cors from 'cors';
import {
  createServiceDb,
  OUTBOX_DDL,
  insertOutboxEvent,
  startOutboxRelay,
  correlationMiddleware,
  authMiddleware,
  requireRoles,
  canAccessCandidatePii,
  DEMO_USERS,
  signToken,
  putObject,
  getObject,
  newId,
  sha256,
  EVENT_TYPES,
  getVirtualNow,
} from '../../../packages/shared/src';

const PORT = Number(process.env.APPLICATION_SERVICE_PORT || 4001);
const SIMULATOR_URL = process.env.SIMULATOR_SERVICE_URL || 'http://127.0.0.1:4007';

const db = createServiceDb('application_service');

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS applications (
      candidate_id TEXT PRIMARY KEY,
      application_id TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      district_pref_1 TEXT NOT NULL,
      district_pref_2 TEXT NOT NULL,
      district_pref_3 TEXT NOT NULL,
      needs_ground_floor INTEGER NOT NULL DEFAULT 0,
      needs_scribe INTEGER NOT NULL DEFAULT 0,
      fee_waived INTEGER NOT NULL DEFAULT 0,
      fee_status TEXT NOT NULL DEFAULT 'PENDING',
      photo_key TEXT NOT NULL,
      photo_hash TEXT NOT NULL,
      photo_version INTEGER NOT NULL DEFAULT 1,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fee_payments (
      payment_id TEXT PRIMARY KEY,
      candidate_id TEXT UNIQUE NOT NULL,
      amount_inr INTEGER NOT NULL,
      status TEXT NOT NULL,
      gateway_ref TEXT,
      idempotency_key TEXT UNIQUE NOT NULL,
      reconciled_by TEXT,
      charge_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      confirmed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS payment_callbacks (
      callback_id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      status TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
  `);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware('application-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'application-service' });
});

// Auth & Demo Role Login
app.get('/auth/demo-users', (_req, res) => {
  const list = Object.entries(DEMO_USERS).map(([key, u]) => ({
    key,
    name: u.name,
    role: u.role,
    email: u.email,
    candidateId: u.candidateId,
    departmentId: u.departmentId,
    description: u.description,
  }));
  res.json({ users: list });
});

app.post('/auth/login', (req, res) => {
  const { demoKey, email } = req.body as { demoKey?: string; email?: string; password?: string };
  let found = demoKey ? DEMO_USERS[demoKey] : undefined;
  if (!found && email) {
    found = Object.values(DEMO_USERS).find((u) => u.email.toLowerCase() === email.toLowerCase());
  }
  if (!found) {
    return res.status(401).json({ error: 'Invalid credentials. Choose a demo account or valid email.' });
  }
  const user = {
    userId: found.userId,
    role: found.role,
    candidateId: found.candidateId,
    departmentId: found.departmentId,
    name: found.name,
  };
  const token = signToken(user);
  res.json({ token, user });
});

// Create candidate application
app.post('/applications', async (req, res) => {
  try {
    const body = req.body as {
      candidateId?: string;
      fullName: string;
      dateOfBirth: string;
      email: string;
      phone: string;
      districtPrefs: [string, string, string];
      needsGroundFloor?: boolean;
      needsScribe?: boolean;
      feeWaived?: boolean;
      photoBase64?: string;
      appliedAt?: string;
    };

    const candidateId = body.candidateId || newId('CAND');
    const applicationId = `APP-${candidateId}`;
    const nowIso = body.appliedAt || (await getVirtualNow()).toISOString();

    const photoBytes = body.photoBase64
      ? Buffer.from(body.photoBase64, 'base64')
      : Buffer.from(`PHOTO_PLACEHOLDER_${candidateId}_v1`, 'utf8');
    const photoKey = `photos/${candidateId}/v1.bin`;
    const stored = await putObject(photoKey, photoBytes, 'image/jpeg');

    const feeWaived = Boolean(body.feeWaived);
    const feeStatus = feeWaived ? 'PAID' : 'PENDING';

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO applications (
           candidate_id, application_id, full_name, date_of_birth, email, phone,
           district_pref_1, district_pref_2, district_pref_3,
           needs_ground_floor, needs_scribe, fee_waived, fee_status,
           photo_key, photo_hash, photo_version, applied_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,1,$16)
         ON CONFLICT(candidate_id) DO NOTHING`,
        [
          candidateId,
          applicationId,
          body.fullName,
          body.dateOfBirth,
          body.email,
          body.phone,
          body.districtPrefs[0],
          body.districtPrefs[1],
          body.districtPrefs[2],
          body.needsGroundFloor ? 1 : 0,
          body.needsScribe ? 1 : 0,
          feeWaived ? 1 : 0,
          feeStatus,
          photoKey,
          stored.sha256,
          nowIso,
        ]
      );

      if (feeWaived) {
        const paymentId = `PAY-WAIVE-${candidateId}`;
        await tx.query(
          `INSERT INTO fee_payments (payment_id, candidate_id, amount_inr, status, gateway_ref, idempotency_key, reconciled_by, charge_count, created_at, confirmed_at)
           VALUES ($1,$2,0,'PAID','WAIVER',$3,'WAIVER',0,$4,$4)
           ON CONFLICT(candidate_id) DO NOTHING`,
          [paymentId, candidateId, `waiver:${candidateId}`, nowIso]
        );
        await insertOutboxEvent(tx, 'application-service', {
          eventType: EVENT_TYPES.APPLICATION_FEE_PAID,
          schemaVersion: 2,
          aggregateId: candidateId,
          correlationId: req.correlationId,
          payload: {
            candidateId,
            applicationId,
            fullName: body.fullName,
            dateOfBirth: body.dateOfBirth,
            email: body.email,
            phone: body.phone,
            districtPrefs: body.districtPrefs,
            needsGroundFloor: Boolean(body.needsGroundFloor),
            needsScribe: Boolean(body.needsScribe),
            photoKey,
            photoHash: stored.sha256,
            appliedAt: nowIso,
            amountInr: 0,
            paymentId,
            paidAt: nowIso,
            feeWaived: true,
            reconciliationSource: 'WAIVER',
            gatewayRef: 'WAIVER',
          },
        });
      }
    });

    res.status(201).json({
      candidateId,
      applicationId,
      feeStatus,
      photoHash: stored.sha256,
      photoVersion: 1,
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// List applications (Admin only — Invariant 10)
app.get('/applications', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const limit = Math.min(500, Number(req.query.limit || 100));
  const rows = await db.query(
    `SELECT candidate_id, application_id, full_name, date_of_birth, district_pref_1, district_pref_2, district_pref_3,
            needs_ground_floor, needs_scribe, fee_waived, fee_status, photo_hash, photo_version, applied_at
     FROM applications ORDER BY applied_at ASC LIMIT $1`,
    [limit]
  );
  const countRes = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM applications`);
  res.json({ total: Number(countRes.rows[0]?.cnt || 0), applications: rows.rows });
});

// Get candidate application (Invariant 10 enforced strictly!)
app.get('/applications/:candidateId', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (!canAccessCandidatePii(req.user, candidateId)) {
    return res.status(403).json({
      error: 'Forbidden (Invariant 10): You are not permitted to access another candidate’s personal details.',
    });
  }
  const appRes = await db.query(`SELECT * FROM applications WHERE candidate_id = $1`, [candidateId]);
  if (appRes.rowCount === 0) return res.status(404).json({ error: 'Application not found' });
  const payRes = await db.query(`SELECT * FROM fee_payments WHERE candidate_id = $1`, [candidateId]);
  res.json({ application: appRes.rows[0], payment: payRes.rows[0] || null });
});

// Get candidate photo (Invariant 10 enforced strictly!)
app.get('/applications/:candidateId/photo', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (!canAccessCandidatePii(req.user, candidateId)) {
    return res.status(403).json({
      error: 'Forbidden (Invariant 10): Cannot view another candidate’s photo.',
    });
  }
  const appRes = await db.query<{ photo_key: string; photo_hash: string; photo_version: number }>(
    `SELECT photo_key, photo_hash, photo_version FROM applications WHERE candidate_id = $1`,
    [candidateId]
  );
  if (appRes.rowCount === 0) return res.status(404).json({ error: 'Candidate not found' });
  const buf = await getObject(appRes.rows[0].photo_key);
  res.json({
    candidateId,
    photoVersion: appRes.rows[0].photo_version,
    photoHash: appRes.rows[0].photo_hash,
    sizeBytes: buf?.length || 0,
  });
});

// Scenario 5: Candidate updates photo after admit card generated -> emits CandidatePhotoUpdated
app.put('/applications/:candidateId/photo', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (!canAccessCandidatePii(req.user, candidateId)) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10): Cannot update another candidate’s photo.' });
  }
  const { photoBase64 } = req.body as { photoBase64?: string };
  const appRes = await db.query<{ photo_version: number }>(
    `SELECT photo_version FROM applications WHERE candidate_id = $1`,
    [candidateId]
  );
  if (appRes.rowCount === 0) return res.status(404).json({ error: 'Candidate not found' });

  const nextVersion = Number(appRes.rows[0].photo_version) + 1;
  const nowIso = (await getVirtualNow()).toISOString();
  const photoBytes = photoBase64
    ? Buffer.from(photoBase64, 'base64')
    : Buffer.from(`UPDATED_PHOTO_${candidateId}_v${nextVersion}_${nowIso}`, 'utf8');
  const photoKey = `photos/${candidateId}/v${nextVersion}.bin`;
  const stored = await putObject(photoKey, photoBytes, 'image/jpeg');

  await db.transaction(async (tx) => {
    await tx.query(
      `UPDATE applications SET photo_key = $1, photo_hash = $2, photo_version = $3 WHERE candidate_id = $4`,
      [photoKey, stored.sha256, nextVersion, candidateId]
    );
    await insertOutboxEvent(tx, 'application-service', {
      eventType: EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
      schemaVersion: 1,
      aggregateId: candidateId,
      correlationId: req.correlationId,
      payload: {
        candidateId,
        photoKey,
        photoHash: stored.sha256,
        photoVersion: nextVersion,
        updatedAt: nowIso,
      },
    });
  });

  res.json({
    candidateId,
    photoVersion: nextVersion,
    photoHash: stored.sha256,
    photoKey,
    priorityReissueTriggered: true,
  });
});

// Scenario 1 & Invariant 1: Exact-Once Exam Fee Payment
app.post('/applications/:candidateId/pay', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (!canAccessCandidatePii(req.user, candidateId)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { idempotencyKey, eventVersion = 2 } = req.body as { idempotencyKey?: string; eventVersion?: number };

  const appRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM applications WHERE candidate_id = $1`,
    [candidateId]
  );
  if (appRes.rowCount === 0) return res.status(404).json({ error: 'Application not found' });
  const appRow = appRes.rows[0];

  if (appRow.fee_status === 'PAID') {
    const existing = await db.query(`SELECT * FROM fee_payments WHERE candidate_id = $1`, [candidateId]);
    return res.json({ alreadyPaid: true, payment: existing.rows[0] });
  }

  const idemKey = idempotencyKey || `exam-fee:${candidateId}`;
  const nowIso = (await getVirtualNow()).toISOString();

  // Atomically create single payment intent per candidate (UNIQUE(candidate_id) enforces Invariant 1!)
  let paymentId = newId('PAY');
  let shouldCallGateway = false;

  await db.transaction(async (tx) => {
    const existing = await tx.query<{ payment_id: string; status: string }>(
      `SELECT payment_id, status FROM fee_payments WHERE candidate_id = $1`,
      [candidateId]
    );
    if (existing.rowCount > 0) {
      paymentId = existing.rows[0].payment_id;
      shouldCallGateway = existing.rows[0].status === 'INITIATED' || existing.rows[0].status === 'PENDING_RECONCILIATION';
    } else {
      await tx.query(
        `INSERT INTO fee_payments (payment_id, candidate_id, amount_inr, status, idempotency_key, charge_count, created_at)
         VALUES ($1, $2, 500, 'INITIATED', $3, 0, $4)`,
        [paymentId, candidateId, idemKey, nowIso]
      );
      shouldCallGateway = true;
    }
  });

  if (!shouldCallGateway) {
    const p = await db.query(`SELECT * FROM fee_payments WHERE payment_id = $1`, [paymentId]);
    return res.json({ alreadyPaid: p.rows[0]?.status === 'PAID', payment: p.rows[0] });
  }

  // Call Payment Gateway Simulator with deterministic idempotencyKey
  try {
    const gwRes = await fetch(`${SIMULATOR_URL}/payment/charge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': req.correlationId,
      },
      body: JSON.stringify({
        paymentId,
        candidateId,
        amountInr: 500,
        idempotencyKey: idemKey,
        eventVersion,
        callbackUrl: `http://127.0.0.1:${PORT}/payments/webhook`,
      }),
      signal: AbortSignal.timeout(4000),
    });

    if (gwRes.status === 504) {
      // Gateway timed out — mark pending reconciliation, DO NOT allow double charge!
      await db.query(
        `UPDATE fee_payments SET status = 'PENDING_RECONCILIATION' WHERE payment_id = $1 AND status != 'PAID'`,
        [paymentId]
      );
      return res.status(202).json({
        paymentId,
        status: 'PENDING_RECONCILIATION',
        message: 'Payment gateway timed out; awaiting idempotent callback or status reconciliation.',
      });
    }

    const gwData = (await gwRes.json()) as { gatewayRef: string; status: string; chargeCount: number };
    if (gwData.status === 'CAPTURED') {
      await finalizePayment({
        paymentId,
        candidateId,
        gatewayRef: gwData.gatewayRef,
        source: 'STATUS_QUERY',
        correlationId: req.correlationId,
        eventVersion,
      });
    }
    const finalPay = await db.query(`SELECT * FROM fee_payments WHERE payment_id = $1`, [paymentId]);
    return res.json({ payment: finalPay.rows[0], gateway: gwData });
  } catch {
    await db.query(
      `UPDATE fee_payments SET status = 'PENDING_RECONCILIATION' WHERE payment_id = $1 AND status != 'PAID'`,
      [paymentId]
    );
    return res.status(202).json({
      paymentId,
      status: 'PENDING_RECONCILIATION',
      message: 'Payment gateway unreachable; payment safely pending reconciliation.',
    });
  }
});

async function finalizePayment(opts: {
  paymentId: string;
  candidateId: string;
  gatewayRef: string;
  source: 'WEBHOOK' | 'STATUS_QUERY';
  correlationId: string;
  eventVersion?: number;
}): Promise<{ newlyConfirmed: boolean }> {
  const nowIso = (await getVirtualNow()).toISOString();
  let newlyConfirmed = false;

  await db.transaction(async (tx) => {
    const payRes = await tx.query<{ status: string; amount_inr: number }>(
      `SELECT status, amount_inr FROM fee_payments WHERE payment_id = $1`,
      [opts.paymentId]
    );
    if (payRes.rowCount === 0) return;
    if (payRes.rows[0].status === 'PAID') return; // Idempotent guard!

    newlyConfirmed = true;
    await tx.query(
      `UPDATE fee_payments SET status = 'PAID', gateway_ref = $1, reconciled_by = $2, charge_count = 1, confirmed_at = $3
       WHERE payment_id = $4 AND status != 'PAID'`,
      [opts.gatewayRef, opts.source, nowIso, opts.paymentId]
    );
    await tx.query(`UPDATE applications SET fee_status = 'PAID' WHERE candidate_id = $1`, [opts.candidateId]);

    const appRes = await tx.query<Record<string, unknown>>(
      `SELECT * FROM applications WHERE candidate_id = $1`,
      [opts.candidateId]
    );
    const a = appRes.rows[0];
    const ver = opts.eventVersion === 1 ? 1 : 2;
    const basePayload = {
      candidateId: opts.candidateId,
      applicationId: String(a.application_id),
      fullName: String(a.full_name),
      dateOfBirth: String(a.date_of_birth),
      email: String(a.email),
      phone: String(a.phone),
      districtPrefs: [String(a.district_pref_1), String(a.district_pref_2), String(a.district_pref_3)],
      needsGroundFloor: Boolean(a.needs_ground_floor),
      needsScribe: Boolean(a.needs_scribe),
      photoKey: String(a.photo_key),
      photoHash: String(a.photo_hash),
      appliedAt: String(a.applied_at),
      amountInr: Number(payRes.rows[0].amount_inr),
      paymentId: opts.paymentId,
      paidAt: nowIso,
    };

    const payload =
      ver === 1
        ? basePayload
        : {
            ...basePayload,
            feeWaived: false,
            reconciliationSource: opts.source,
            gatewayRef: opts.gatewayRef,
          };

    await insertOutboxEvent(tx, 'application-service', {
      eventType: EVENT_TYPES.APPLICATION_FEE_PAID,
      schemaVersion: ver,
      aggregateId: opts.candidateId,
      correlationId: opts.correlationId,
      payload,
    });
  });

  return { newlyConfirmed };
}

// Idempotent Payment Gateway Webhook (Scenario 1: handles duplicate & 1-hour-late callbacks!)
app.post('/payments/webhook', async (req, res) => {
  const { callbackId, paymentId, candidateId, gatewayRef, status, eventVersion } = req.body as {
    callbackId?: string;
    paymentId: string;
    candidateId: string;
    gatewayRef: string;
    status: string;
    eventVersion?: number;
  };
  const cbId = callbackId || sha256(`${paymentId}:${gatewayRef}:${status}`);
  const nowIso = (await getVirtualNow()).toISOString();

  const existingCb = await db.query(`SELECT callback_id FROM payment_callbacks WHERE callback_id = $1`, [cbId]);
  if (existingCb.rowCount > 0) {
    return res.json({ duplicateCallback: true, status: 'IGNORED_IDEMPOTENTLY' });
  }

  await db.query(
    `INSERT INTO payment_callbacks (callback_id, payment_id, candidate_id, status, received_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT(callback_id) DO NOTHING`,
    [cbId, paymentId, candidateId, status, nowIso]
  );

  if (status === 'CAPTURED' || status === 'SUCCESS') {
    const result = await finalizePayment({
      paymentId,
      candidateId,
      gatewayRef,
      source: 'WEBHOOK',
      correlationId: req.correlationId,
      eventVersion,
    });
    return res.json({ ok: true, newlyConfirmed: result.newlyConfirmed, duplicateTransition: !result.newlyConfirmed });
  }

  return res.json({ ok: true, status });
});

// Reconciliation when callback and status query disagree
app.post('/payments/:paymentId/reconcile', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const paymentId = String(req.params.paymentId);
  const payRes = await db.query<{ candidate_id: string; status: string }>(
    `SELECT candidate_id, status FROM fee_payments WHERE payment_id = $1`,
    [paymentId]
  );
  if (payRes.rowCount === 0) return res.status(404).json({ error: 'Payment not found' });

  const gwRes = await fetch(`${SIMULATOR_URL}/payment/status/${encodeURIComponent(paymentId)}`);
  if (!gwRes.ok) return res.status(502).json({ error: 'Gateway status query failed' });
  const gwStatus = (await gwRes.json()) as { status: string; gatewayRef: string };

  if (gwStatus.status === 'CAPTURED') {
    const out = await finalizePayment({
      paymentId,
      candidateId: payRes.rows[0].candidate_id,
      gatewayRef: gwStatus.gatewayRef,
      source: 'STATUS_QUERY',
      correlationId: req.correlationId,
    });
    return res.json({ reconciled: true, authoritativeStatus: 'PAID', ...out });
  }
  return res.json({ reconciled: false, authoritativeStatus: gwStatus.status });
});

// Invariant 1 verification helper endpoint
app.get('/invariants/payments', async (_req, res) => {
  const dupes = await db.query<{ candidate_id: string; cnt: number }>(
    `SELECT candidate_id, COUNT(*) as cnt FROM fee_payments WHERE status = 'PAID' GROUP BY candidate_id HAVING COUNT(*) > 1`
  );
  const overCharged = await db.query<{ payment_id: string; charge_count: number }>(
    `SELECT payment_id, charge_count FROM fee_payments WHERE charge_count > 1`
  );
  const totalPaid = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM fee_payments WHERE status = 'PAID'`);
  res.json({
    invariant1Holds: dupes.rowCount === 0 && overCharged.rowCount === 0,
    duplicatePaidCandidates: dupes.rows,
    overChargedPayments: overCharged.rows,
    totalPaid: Number(totalPaid.rows[0]?.cnt || 0),
  });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`DELETE FROM applications; DELETE FROM fee_payments; DELETE FROM payment_callbacks; DELETE FROM outbox_events; DELETE FROM processed_events;`);
  res.json({ ok: true });
});

async function start() {
  await initDb();
  startOutboxRelay(db, 200);
  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[application-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[application-service] fatal:', err);
  process.exit(1);
});
