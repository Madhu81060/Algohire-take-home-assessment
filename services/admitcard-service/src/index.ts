import express from 'express';
import cors from 'cors';
import {
  createServiceDb,
  OUTBOX_DDL,
  insertOutboxEvent,
  claimEventIdempotently,
  startOutboxRelay,
  startEventConsumer,
  enqueueJob,
  correlationMiddleware,
  authMiddleware,
  requireRoles,
  canAccessCandidatePii,
  getObject,
  verifyQrToken,
  EVENT_TYPES,
  newId,
  getVirtualNow,
} from '../../../packages/shared/src';

const PORT = Number(process.env.ADMITCARD_SERVICE_PORT || 4003);
const db = createServiceDb('admitcard_service');

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS candidate_allocations_proj (
      candidate_id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      phone TEXT NOT NULL,
      centre_code TEXT NOT NULL,
      centre_name TEXT NOT NULL,
      district TEXT NOT NULL,
      shift INTEGER NOT NULL,
      seat_number INTEGER NOT NULL,
      is_ground_floor INTEGER NOT NULL DEFAULT 0,
      scribe_assigned INTEGER NOT NULL DEFAULT 0,
      photo_hash TEXT NOT NULL,
      current_version INTEGER NOT NULL DEFAULT 0,
      gen_status TEXT NOT NULL DEFAULT 'NOT_STARTED',
      queue_priority INTEGER NOT NULL DEFAULT 10,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admit_cards (
      card_id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL, -- ACTIVE | SUPERSEDED | REVOKED
      centre_code TEXT NOT NULL,
      centre_name TEXT NOT NULL,
      district TEXT NOT NULL,
      shift INTEGER NOT NULL,
      seat_number INTEGER NOT NULL,
      photo_hash TEXT NOT NULL,
      pdf_key TEXT NOT NULL,
      qr_token TEXT UNIQUE NOT NULL,
      reason TEXT,
      issued_at TEXT NOT NULL,
      revoked_at TEXT,
      UNIQUE (candidate_id, version)
    );

    CREATE TABLE IF NOT EXISTS generation_runs (
      run_id TEXT PRIMARY KEY,
      total_candidates INTEGER NOT NULL,
      started_at TEXT NOT NULL
    );
  `);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware('admitcard-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'admitcard-service' });
});

// Scenario 4 & 6: Bulk Admit Card Generation (enqueues PRIORITY 10 jobs idempotently)
app.post('/admit-cards/generate-bulk', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const candidates = await db.query<Record<string, unknown>>(
    `SELECT * FROM candidate_allocations_proj ORDER BY candidate_id ASC`
  );
  const runId = newId('ADMITRUN');
  const nowIso = (await getVirtualNow()).toISOString();

  await db.query(
    `INSERT INTO generation_runs (run_id, total_candidates, started_at) VALUES ($1,$2,$3)`,
    [runId, candidates.rowCount, nowIso]
  );

  let enqueued = 0;
  for (const c of candidates.rows) {
    const candidateId = String(c.candidate_id);
    const targetVersion = Math.max(1, Number(c.current_version) || 1);
    const existingActive = await db.query(
      `SELECT card_id FROM admit_cards WHERE candidate_id = $1 AND version = $2 AND status = 'ACTIVE'`,
      [candidateId, targetVersion]
    );
    if (existingActive.rowCount > 0) continue;

    await db.query(
      `UPDATE candidate_allocations_proj SET current_version = $1, gen_status = 'QUEUED', queue_priority = 10, updated_at = $2
       WHERE candidate_id = $3`,
      [targetVersion, nowIso, candidateId]
    );

    await enqueueJob({
      queue: 'admitcard',
      jobId: `admitcard:${candidateId}:v${targetVersion}`,
      priority: 10, // BULK priority
      correlationId: req.correlationId,
      payload: {
        candidateId,
        version: targetVersion,
        fullName: String(c.full_name),
        dateOfBirth: String(c.date_of_birth),
        centreCode: String(c.centre_code),
        centreName: String(c.centre_name),
        district: String(c.district),
        shift: Number(c.shift),
        seatNumber: Number(c.seat_number),
        isGroundFloor: Boolean(c.is_ground_floor),
        scribeAssigned: Boolean(c.scribe_assigned),
        photoHash: String(c.photo_hash),
        reason: 'BULK_RELEASE',
      },
    });
    enqueued += 1;
  }

  res.status(202).json({
    runId,
    totalCandidates: candidates.rowCount,
    enqueued,
    priority: 'BULK (10)',
  });
});

// Worker callback to commit generated Admit Card atomically + emit AdmitCardIssued event
app.post('/internal/admit-cards/commit', async (req, res) => {
  const body = req.body as {
    cardId: string;
    candidateId: string;
    version: number;
    centreCode: string;
    centreName: string;
    district: string;
    shift: number;
    seatNumber: number;
    photoHash: string;
    pdfKey: string;
    qrToken: string;
    reason?: string;
    issuedAt: string;
  };

  let committed = false;
  await db.transaction(async (tx) => {
    const existing = await tx.query(
      `SELECT card_id FROM admit_cards WHERE candidate_id = $1 AND version = $2`,
      [body.candidateId, body.version]
    );
    if (existing.rowCount > 0) return; // Idempotent worker retry guard!

    // Supersede any older active cards (Invariant 8)
    await tx.query(
      `UPDATE admit_cards SET status = 'SUPERSEDED', revoked_at = $1, reason = COALESCE(reason, 'Superseded by newer version')
       WHERE candidate_id = $2 AND version < $3 AND status = 'ACTIVE'`,
      [body.issuedAt, body.candidateId, body.version]
    );

    // Check if an even newer version has already been requested (stale worker job protection)
    const proj = await tx.query<{ current_version: number; phone: string }>(
      `SELECT current_version, phone FROM candidate_allocations_proj WHERE candidate_id = $1`,
      [body.candidateId]
    );
    const desiredVersion = Number(proj.rows[0]?.current_version || body.version);
    const cardStatus = body.version < desiredVersion ? 'SUPERSEDED' : 'ACTIVE';

    await tx.query(
      `INSERT INTO admit_cards (card_id, candidate_id, version, status, centre_code, centre_name, district, shift, seat_number, photo_hash, pdf_key, qr_token, reason, issued_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        body.cardId,
        body.candidateId,
        body.version,
        cardStatus,
        body.centreCode,
        body.centreName,
        body.district,
        body.shift,
        body.seatNumber,
        body.photoHash,
        body.pdfKey,
        body.qrToken,
        body.reason || 'ISSUED',
        body.issuedAt,
      ]
    );

    if (cardStatus === 'ACTIVE') {
      await tx.query(
        `UPDATE candidate_allocations_proj SET gen_status = 'READY', updated_at = $1 WHERE candidate_id = $2`,
        [body.issuedAt, body.candidateId]
      );
    }

    await insertOutboxEvent(tx, 'admitcard-service', {
      eventType: EVENT_TYPES.ADMIT_CARD_ISSUED,
      schemaVersion: 1,
      aggregateId: body.candidateId,
      correlationId: req.correlationId,
      payload: {
        cardId: body.cardId,
        candidateId: body.candidateId,
        version: body.version,
        status: cardStatus,
        centreCode: body.centreCode,
        centreName: body.centreName,
        shift: body.shift,
        photoHash: body.photoHash,
        qrToken: body.qrToken,
        phone: proj.rows[0]?.phone || '',
        reason: body.reason || 'ISSUED',
        issuedAt: body.issuedAt,
      },
    });
    committed = true;
  });

  res.json({ ok: true, committed });
});

// Scenario 6: Lightweight admit card status & progress endpoint (Candidate, Helpdesk, Admin)
app.get('/admit-cards/:candidateId/status', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10)' });
  }
  const proj = await db.query<Record<string, unknown>>(
    `SELECT candidate_id, centre_code, centre_name, district, shift, current_version, gen_status, queue_priority, updated_at
     FROM candidate_allocations_proj WHERE candidate_id = $1`,
    [candidateId]
  );
  if (proj.rowCount === 0) return res.status(404).json({ error: 'Candidate allocation not found yet' });

  const activeCard = await db.query<Record<string, unknown>>(
    `SELECT card_id, version, status, photo_hash, qr_token, issued_at, reason
     FROM admit_cards WHERE candidate_id = $1 ORDER BY version DESC`,
    [candidateId]
  );

  const progress = await db.query<{ gen_status: string; cnt: number }>(
    `SELECT gen_status, COUNT(*) as cnt FROM candidate_allocations_proj GROUP BY gen_status`
  );
  const summary: Record<string, number> = {};
  let total = 0;
  for (const r of progress.rows) {
    summary[r.gen_status] = Number(r.cnt);
    total += Number(r.cnt);
  }
  const ready = summary.READY || 0;

  res.json({
    candidateId,
    status: proj.rows[0].gen_status,
    currentVersion: Number(proj.rows[0].current_version),
    priority: Number(proj.rows[0].queue_priority) === 1 ? 'URGENT' : 'BULK',
    centreCode: proj.rows[0].centre_code,
    centreName: proj.rows[0].centre_name,
    shift: Number(proj.rows[0].shift),
    activeCard: activeCard.rows.find((c) => c.status === 'ACTIVE') || null,
    cardHistory: activeCard.rows.map((c) => ({
      cardId: c.card_id,
      version: c.version,
      status: c.status,
      reason: c.reason,
      issuedAt: c.issued_at,
    })),
    bulkProgress: {
      total,
      ready,
      queued: summary.QUEUED || 0,
      percent: total > 0 ? Math.round((ready / total) * 100) : 0,
    },
  });
});

// Download PDF from S3/MinIO object storage (Invariant 10 enforced)
app.get('/admit-cards/:candidateId/pdf', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (!canAccessCandidatePii(req.user, candidateId)) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10): Cannot download another candidate’s admit card.' });
  }
  const card = await db.query<{ card_id: string; pdf_key: string; version: number }>(
    `SELECT card_id, pdf_key, version FROM admit_cards WHERE candidate_id = $1 AND status = 'ACTIVE' ORDER BY version DESC LIMIT 1`,
    [candidateId]
  );
  if (card.rowCount === 0) {
    return res.status(202).json({ status: 'GENERATING', message: 'Admit card is still being generated. Check /status.' });
  }
  const pdf = await getObject(card.rows[0].pdf_key);
  if (!pdf) return res.status(404).json({ error: 'Admit card PDF missing from object store' });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="AdmitCard_${candidateId}_v${card.rows[0].version}.pdf"`);
  res.send(pdf);
});

// Public QR Code Verification (Invariant 8: replaced or revoked cards show INVALID immediately!)
app.get('/admit-cards/verify', async (req, res) => {
  const token = String(req.query.token || '');
  if (!token) return res.status(400).json({ valid: false, error: 'Missing QR token' });

  const sigCheck = verifyQrToken(token);
  if (!sigCheck.valid || !sigCheck.payload) {
    return res.json({ valid: false, status: 'TAMPERED_SIGNATURE', message: 'QR cryptographic signature is invalid.' });
  }

  const cardRes = await db.query<Record<string, unknown>>(
    `SELECT card_id, candidate_id, version, status, centre_code, centre_name, shift, reason, issued_at, revoked_at
     FROM admit_cards WHERE qr_token = $1`,
    [token]
  );
  if (cardRes.rowCount === 0) {
    return res.json({ valid: false, status: 'UNKNOWN', message: 'Admit card not found in registry.' });
  }
  const c = cardRes.rows[0];
  const isValid = c.status === 'ACTIVE';
  // Note: Public QR check returns minimal verification fields (no DOB/phone/email/photo — Invariant 10!)
  return res.json({
    valid: isValid,
    status: c.status,
    cardId: c.card_id,
    candidateId: c.candidate_id,
    version: Number(c.version),
    centreCode: c.centre_code,
    centreName: c.centre_name,
    shift: Number(c.shift),
    issuedAt: c.issued_at,
    revokedAt: c.revoked_at || null,
    reason: isValid ? 'Verified active admit card' : `INVALID: Card is ${c.status} (${c.reason || 'superseded'})`,
  });
});

app.get('/admit-cards/progress/summary', async (_req, res) => {
  const rows = await db.query<{ gen_status: string; cnt: number }>(
    `SELECT gen_status, COUNT(*) as cnt FROM candidate_allocations_proj GROUP BY gen_status`
  );
  const cards = await db.query<{ status: string; cnt: number }>(
    `SELECT status, COUNT(*) as cnt FROM admit_cards GROUP BY status`
  );
  res.json({ candidateStates: rows.rows, cardStates: cards.rows });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`DELETE FROM candidate_allocations_proj; DELETE FROM admit_cards; DELETE FROM generation_runs; DELETE FROM outbox_events; DELETE FROM processed_events;`);
  res.json({ ok: true });
});

async function enqueueUrgentReissue(
  candidateId: string,
  reason: string,
  correlationId: string
): Promise<void> {
  const nowIso = (await getVirtualNow()).toISOString();
  const projRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM candidate_allocations_proj WHERE candidate_id = $1`,
    [candidateId]
  );
  if (projRes.rowCount === 0) return;
  const p = projRes.rows[0];
  const nextVersion = Number(p.current_version || 0) + 1;

  await db.transaction(async (tx) => {
    // Immediately revoke existing active cards so QR checks fail right away (Invariant 8!)
    await tx.query(
      `UPDATE admit_cards SET status = 'REVOKED', revoked_at = $1, reason = $2
       WHERE candidate_id = $3 AND status = 'ACTIVE'`,
      [nowIso, reason, candidateId]
    );
    await tx.query(
      `UPDATE candidate_allocations_proj SET current_version = $1, gen_status = 'QUEUED', queue_priority = 1, updated_at = $2
       WHERE candidate_id = $3`,
      [nextVersion, nowIso, candidateId]
    );
    await insertOutboxEvent(tx, 'admitcard-service', {
      eventType: EVENT_TYPES.ADMIT_CARD_REVOKED,
      schemaVersion: 1,
      aggregateId: candidateId,
      correlationId,
      payload: { candidateId, revokedAt: nowIso, reason, nextVersion },
    });
  });

  // Enqueue at PRIORITY 1 (URGENT) so it jumps ahead of any bulk admit card run (Scenario 5 & 3!)
  await enqueueJob({
    queue: 'admitcard',
    jobId: `admitcard:${candidateId}:v${nextVersion}`,
    priority: 1,
    correlationId,
    payload: {
      candidateId,
      version: nextVersion,
      fullName: String(p.full_name),
      dateOfBirth: String(p.date_of_birth),
      centreCode: String(p.centre_code),
      centreName: String(p.centre_name),
      district: String(p.district),
      shift: Number(p.shift),
      seatNumber: Number(p.seat_number),
      isGroundFloor: Boolean(p.is_ground_floor),
      scribeAssigned: Boolean(p.scribe_assigned),
      photoHash: String(p.photo_hash),
      reason,
    },
  });
}

async function start() {
  await initDb();
  startOutboxRelay(db, 200);

  startEventConsumer({
    consumerGroup: 'admitcard-service',
    eventTypes: [
      EVENT_TYPES.ALLOCATION_COMPLETED,
      EVENT_TYPES.CANDIDATE_REALLOCATED,
      EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
    ],
    handler: async (ev) => {
      if (ev.eventType === EVENT_TYPES.ALLOCATION_COMPLETED) {
        const assignments = (ev.payload.assignments as Array<Record<string, unknown>>) || [];
        await db.transaction(async (tx) => {
          const claimed = await claimEventIdempotently(tx, ev.eventId, 'admitcard-service');
          if (!claimed) return;
          for (const a of assignments) {
            await tx.query(
              `INSERT INTO candidate_allocations_proj (
                 candidate_id, full_name, date_of_birth, phone, centre_code, centre_name, district,
                 shift, seat_number, is_ground_floor, scribe_assigned, photo_hash, current_version, gen_status, queue_priority, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,0,'NOT_STARTED',10,$13)
               ON CONFLICT(candidate_id) DO UPDATE SET
                 centre_code = excluded.centre_code,
                 centre_name = excluded.centre_name,
                 district = excluded.district,
                 shift = excluded.shift,
                 seat_number = excluded.seat_number,
                 is_ground_floor = excluded.is_ground_floor,
                 scribe_assigned = excluded.scribe_assigned,
                 updated_at = excluded.updated_at`,
              [
                String(a.candidateId),
                String(a.fullName || a.candidateId),
                String(a.dateOfBirth || '1998-01-01'),
                String(a.phone || ''),
                String(a.centreCode),
                String(a.centreName || a.centreCode),
                String(a.district),
                Number(a.shift),
                Number(a.seatNumber),
                a.isGroundFloor ? 1 : 0,
                a.scribeAssigned ? 1 : 0,
                String(a.photoHash || ''),
                ev.occurredAt,
              ]
            );
          }
        });
      } else if (ev.eventType === EVENT_TYPES.CANDIDATE_REALLOCATED) {
        const p = ev.payload;
        const candidateId = String(p.candidateId);
        let claimed = false;
        await db.transaction(async (tx) => {
          claimed = await claimEventIdempotently(tx, ev.eventId, 'admitcard-service');
          if (!claimed) return;
          await tx.query(
            `UPDATE candidate_allocations_proj
             SET centre_code = $1, centre_name = $2, district = $3, shift = $4, seat_number = $5,
                 is_ground_floor = $6, scribe_assigned = $7, updated_at = $8
             WHERE candidate_id = $9`,
            [
              String(p.newCentreCode),
              String(p.newCentreName || p.newCentreCode),
              String(p.district),
              Number(p.shift),
              Number(p.seatNumber),
              p.isGroundFloor ? 1 : 0,
              p.scribeAssigned ? 1 : 0,
              ev.occurredAt,
              candidateId,
            ]
          );
        });
        if (claimed) {
          await enqueueUrgentReissue(
            candidateId,
            `Centre ${p.oldCentreCode} cancelled -> reallocated to ${p.newCentreCode}`,
            ev.correlationId
          );
        }
      } else if (ev.eventType === EVENT_TYPES.CANDIDATE_PHOTO_UPDATED) {
        const p = ev.payload;
        const candidateId = String(p.candidateId);
        let claimed = false;
        await db.transaction(async (tx) => {
          claimed = await claimEventIdempotently(tx, ev.eventId, 'admitcard-service');
          if (!claimed) return;
          await tx.query(
            `UPDATE candidate_allocations_proj SET photo_hash = $1, updated_at = $2 WHERE candidate_id = $3`,
            [String(p.photoHash), ev.occurredAt, candidateId]
          );
        });
        if (claimed) {
          await enqueueUrgentReissue(candidateId, `Candidate photo updated (v${p.photoVersion})`, ev.correlationId);
        }
      }
    },
  });

  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[admitcard-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[admitcard-service] fatal:', err);
  process.exit(1);
});
