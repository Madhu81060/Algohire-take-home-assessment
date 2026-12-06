import express from 'express';
import cors from 'cors';
import {
  createServiceDb,
  OUTBOX_DDL,
  insertOutboxEvent,
  claimEventIdempotently,
  startOutboxRelay,
  startEventConsumer,
  correlationMiddleware,
  authMiddleware,
  requireRoles,
  EVENT_TYPES,
  upcastApplicationFeePaidToV2,
  runDeterministicAllocation,
  reallocateCancelledCentre,
  newId,
  getVirtualNow,
  type AllocatableCandidate,
  type CentreSpec,
  type SeatAssignment,
} from '../../../packages/shared/src';

const PORT = Number(process.env.ALLOCATION_SERVICE_PORT || 4002);
const db = createServiceDb('allocation_service');

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS eligible_candidates (
      candidate_id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      district_pref_1 TEXT NOT NULL,
      district_pref_2 TEXT NOT NULL,
      district_pref_3 TEXT NOT NULL,
      needs_ground_floor INTEGER NOT NULL DEFAULT 0,
      needs_scribe INTEGER NOT NULL DEFAULT 0,
      photo_hash TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      event_schema_version INTEGER NOT NULL DEFAULT 2
    );

    CREATE TABLE IF NOT EXISTS centres (
      centre_code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      district TEXT NOT NULL,
      total_seats INTEGER NOT NULL,
      ground_floor_seats INTEGER NOT NULL,
      scribe_rooms INTEGER NOT NULL,
      cancelled INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS seat_allocations (
      candidate_id TEXT PRIMARY KEY,
      centre_code TEXT NOT NULL,
      district TEXT NOT NULL,
      shift INTEGER NOT NULL,
      seat_number INTEGER NOT NULL,
      is_ground_floor INTEGER NOT NULL DEFAULT 0,
      scribe_assigned INTEGER NOT NULL DEFAULT 0,
      allocation_run TEXT NOT NULL,
      allocated_at TEXT NOT NULL,
      UNIQUE (centre_code, shift, seat_number)
    );

    CREATE TABLE IF NOT EXISTS allocation_runs (
      run_id TEXT PRIMARY KEY,
      candidate_count INTEGER NOT NULL,
      unallocated_count INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS attendance (
      candidate_id TEXT NOT NULL,
      shift INTEGER NOT NULL,
      centre_code TEXT NOT NULL,
      status TEXT NOT NULL, -- PRESENT | ABSENT
      recorded_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (candidate_id, shift)
    );
  `);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware('allocation-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'allocation-service' });
});

// Manage Exam Centres
app.post('/centres', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const { centres } = req.body as { centres: CentreSpec[] };
  await db.transaction(async (tx) => {
    for (const c of centres) {
      await tx.query(
        `INSERT INTO centres (centre_code, name, district, total_seats, ground_floor_seats, scribe_rooms, cancelled)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(centre_code) DO UPDATE SET
           name = excluded.name,
           district = excluded.district,
           total_seats = excluded.total_seats,
           ground_floor_seats = excluded.ground_floor_seats,
           scribe_rooms = excluded.scribe_rooms`,
        [c.centreCode, c.name, c.district, c.totalSeats, c.groundFloorSeats, c.scribeRooms, c.cancelled ? 1 : 0]
      );
    }
  });
  res.status(201).json({ count: centres.length });
});

app.get('/centres', async (_req, res) => {
  const centres = await db.query<Record<string, unknown>>(`SELECT * FROM centres ORDER BY centre_code ASC`);
  const usage = await db.query<{
    centre_code: string;
    shift: number;
    used_total: number;
    used_ground: number;
    used_scribe: number;
  }>(
    `SELECT centre_code, shift,
            COUNT(*) as used_total,
            SUM(is_ground_floor) as used_ground,
            SUM(scribe_assigned) as used_scribe
     FROM seat_allocations GROUP BY centre_code, shift`
  );
  res.json({ centres: centres.rows, shiftUsage: usage.rows });
});

// Scenario 2 & Invariants 2, 3: Deterministic Allocation Run
app.post('/allocations/run', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const candRows = await db.query<Record<string, unknown>>(
    `SELECT * FROM eligible_candidates ORDER BY applied_at ASC, candidate_id ASC`
  );
  const centreRows = await db.query<Record<string, unknown>>(`SELECT * FROM centres ORDER BY centre_code ASC`);

  const candidates: AllocatableCandidate[] = candRows.rows.map((r) => ({
    candidateId: String(r.candidate_id),
    appliedAt: String(r.applied_at),
    districtPrefs: [String(r.district_pref_1), String(r.district_pref_2), String(r.district_pref_3)],
    needsGroundFloor: Boolean(r.needs_ground_floor),
    needsScribe: Boolean(r.needs_scribe),
  }));

  const centres: CentreSpec[] = centreRows.rows.map((r) => ({
    centreCode: String(r.centre_code),
    name: String(r.name),
    district: String(r.district),
    totalSeats: Number(r.total_seats),
    groundFloorSeats: Number(r.ground_floor_seats),
    scribeRooms: Number(r.scribe_rooms),
    cancelled: Boolean(r.cancelled),
  }));

  const centreNameMap = new Map(centres.map((c) => [c.centreCode, c.name]));
  const candMetaMap = new Map(candRows.rows.map((r) => [String(r.candidate_id), r]));

  const result = runDeterministicAllocation(candidates, centres, [1, 2, 3]);
  const runId = newId('ALLOC');
  const nowIso = (await getVirtualNow()).toISOString();

  await db.transaction(async (tx) => {
    await tx.query(`DELETE FROM seat_allocations`);
    for (const a of result.assignments) {
      await tx.query(
        `INSERT INTO seat_allocations (candidate_id, centre_code, district, shift, seat_number, is_ground_floor, scribe_assigned, allocation_run, allocated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          a.candidateId,
          a.centreCode,
          a.district,
          a.shift,
          a.seatNumber,
          a.isGroundFloor ? 1 : 0,
          a.scribeAssigned ? 1 : 0,
          runId,
          nowIso,
        ]
      );
    }

    await tx.query(
      `INSERT INTO allocation_runs (run_id, candidate_count, unallocated_count, fingerprint, created_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [runId, result.assignments.length, result.unallocated.length, result.fingerprint, nowIso]
    );

    const enriched = result.assignments.map((a) => {
      const m = candMetaMap.get(a.candidateId);
      return {
        ...a,
        centreName: centreNameMap.get(a.centreCode) || a.centreCode,
        fullName: m ? String(m.full_name) : a.candidateId,
        dateOfBirth: m ? String(m.date_of_birth) : '1998-01-01',
        phone: m ? String(m.phone) : '',
        photoHash: m ? String(m.photo_hash) : '',
      };
    });

    await insertOutboxEvent(tx, 'allocation-service', {
      eventType: EVENT_TYPES.ALLOCATION_COMPLETED,
      schemaVersion: 1,
      aggregateId: runId,
      correlationId: req.correlationId,
      payload: {
        runId,
        totalAllocated: result.assignments.length,
        fingerprint: result.fingerprint,
        assignments: enriched,
      },
    });
  });

  res.json({
    runId,
    allocatedCount: result.assignments.length,
    unallocatedCount: result.unallocated.length,
    fingerprint: result.fingerprint,
  });
});

// Scenario 3: Emergency Centre Cancellation (minimal disruption reallocation)
app.post('/centres/:centreCode/cancel', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const centreCode = String(req.params.centreCode);
  const reason = String((req.body as { reason?: string }).reason || 'Emergency venue cancellation by district authority');

  const centreRes = await db.query(`SELECT * FROM centres WHERE centre_code = $1`, [centreCode]);
  if (centreRes.rowCount === 0) return res.status(404).json({ error: 'Centre not found' });

  const allAllocRows = await db.query<Record<string, unknown>>(`SELECT * FROM seat_allocations`);
  const allCentresRows = await db.query<Record<string, unknown>>(`SELECT * FROM centres`);
  const allCandRows = await db.query<Record<string, unknown>>(`SELECT * FROM eligible_candidates`);

  const existingAssignments: SeatAssignment[] = allAllocRows.rows.map((r) => ({
    candidateId: String(r.candidate_id),
    centreCode: String(r.centre_code),
    district: String(r.district),
    shift: Number(r.shift),
    seatNumber: Number(r.seat_number),
    isGroundFloor: Boolean(r.is_ground_floor),
    scribeAssigned: Boolean(r.scribe_assigned),
  }));

  const centres: CentreSpec[] = allCentresRows.rows.map((r) => ({
    centreCode: String(r.centre_code),
    name: String(r.name),
    district: String(r.district),
    totalSeats: Number(r.total_seats),
    groundFloorSeats: Number(r.ground_floor_seats),
    scribeRooms: Number(r.scribe_rooms),
    cancelled: Boolean(r.cancelled),
  }));
  const centreNameMap = new Map(centres.map((c) => [c.centreCode, c.name]));

  const candMap = new Map<string, AllocatableCandidate>();
  const candMetaMap = new Map<string, Record<string, unknown>>();
  for (const r of allCandRows.rows) {
    candMetaMap.set(String(r.candidate_id), r);
    candMap.set(String(r.candidate_id), {
      candidateId: String(r.candidate_id),
      appliedAt: String(r.applied_at),
      districtPrefs: [String(r.district_pref_1), String(r.district_pref_2), String(r.district_pref_3)],
      needsGroundFloor: Boolean(r.needs_ground_floor),
      needsScribe: Boolean(r.needs_scribe),
    });
  }

  const reallocated = reallocateCancelledCentre(centreCode, existingAssignments, candMap, centres, [1, 2, 3]);
  const nowIso = (await getVirtualNow()).toISOString();
  const runId = newId('REALLOC');

  await db.transaction(async (tx) => {
    await tx.query(`UPDATE centres SET cancelled = 1 WHERE centre_code = $1`, [centreCode]);

    for (const m of reallocated.moved) {
      await tx.query(
        `UPDATE seat_allocations
         SET centre_code = $1, district = $2, shift = $3, seat_number = $4,
             is_ground_floor = $5, scribe_assigned = $6, allocation_run = $7, allocated_at = $8
         WHERE candidate_id = $9`,
        [
          m.centreCode,
          m.district,
          m.shift,
          m.seatNumber,
          m.isGroundFloor ? 1 : 0,
          m.scribeAssigned ? 1 : 0,
          runId,
          nowIso,
          m.candidateId,
        ]
      );

      const meta = candMetaMap.get(m.candidateId);
      await insertOutboxEvent(tx, 'allocation-service', {
        eventType: EVENT_TYPES.CANDIDATE_REALLOCATED,
        schemaVersion: 1,
        aggregateId: m.candidateId,
        correlationId: req.correlationId,
        payload: {
          candidateId: m.candidateId,
          oldCentreCode: centreCode,
          newCentreCode: m.centreCode,
          newCentreName: centreNameMap.get(m.centreCode) || m.centreCode,
          district: m.district,
          shift: m.shift,
          seatNumber: m.seatNumber,
          isGroundFloor: m.isGroundFloor,
          scribeAssigned: m.scribeAssigned,
          phone: meta ? String(meta.phone) : '',
          fullName: meta ? String(meta.full_name) : m.candidateId,
          reason,
        },
      });
    }

    await insertOutboxEvent(tx, 'allocation-service', {
      eventType: EVENT_TYPES.CENTRE_CANCELLED,
      schemaVersion: 1,
      aggregateId: centreCode,
      correlationId: req.correlationId,
      payload: {
        centreCode,
        reason,
        movedCount: reallocated.moved.length,
        untouchedCount: reallocated.untouchedCount,
        cancelledAt: nowIso,
      },
    });
  });

  res.json({
    cancelledCentreCode: centreCode,
    movedCount: reallocated.moved.length,
    untouchedCount: reallocated.untouchedCount,
    unallocatedCount: reallocated.unallocated.length,
    movedCandidates: reallocated.moved.map((m) => ({
      candidateId: m.candidateId,
      newCentreCode: m.centreCode,
      shift: m.shift,
      seatNumber: m.seatNumber,
    })),
  });
});

// Scenario 15: Offline / Late Attendance Ingestion (out-of-order safe)
app.post('/attendance/sync', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (req, res) => {
  const { centreCode, records } = req.body as {
    centreCode: string;
    records: Array<{ candidateId: string; shift: number; status: 'PRESENT' | 'ABSENT'; recordedAt?: string }>;
  };
  const nowIso = (await getVirtualNow()).toISOString();

  await db.transaction(async (tx) => {
    for (const rec of records) {
      await tx.query(
        `INSERT INTO attendance (candidate_id, shift, centre_code, status, recorded_at, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT(candidate_id, shift) DO UPDATE SET
           status = excluded.status,
           recorded_at = excluded.recorded_at,
           synced_at = excluded.synced_at`,
        [rec.candidateId, rec.shift, centreCode, rec.status, rec.recordedAt || nowIso, nowIso]
      );
    }

    await insertOutboxEvent(tx, 'allocation-service', {
      eventType: EVENT_TYPES.ATTENDANCE_SYNCED,
      schemaVersion: 1,
      aggregateId: centreCode,
      correlationId: req.correlationId,
      payload: {
        centreCode,
        syncedAt: nowIso,
        records,
      },
    });
  });

  res.json({ synced: records.length, centreCode, syncedAt: nowIso });
});

app.get('/allocations/:candidateId', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10)' });
  }
  const row = await db.query(
    `SELECT a.*, c.name as centre_name, c.cancelled as centre_cancelled
     FROM seat_allocations a LEFT JOIN centres c ON a.centre_code = c.centre_code
     WHERE a.candidate_id = $1`,
    [candidateId]
  );
  if (row.rowCount === 0) return res.status(404).json({ error: 'Allocation not found' });
  res.json({ allocation: row.rows[0] });
});

app.get('/allocations', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const limit = Math.min(500, Number(req.query.limit || 200));
  const rows = await db.query(`SELECT * FROM seat_allocations ORDER BY candidate_id ASC LIMIT $1`, [limit]);
  const total = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM seat_allocations`);
  const runs = await db.query(`SELECT * FROM allocation_runs ORDER BY created_at DESC LIMIT 10`);
  res.json({ total: Number(total.rows[0]?.cnt || 0), allocations: rows.rows, runs: runs.rows });
});

// Invariants 2 & 3 verifier endpoint
app.get('/invariants/allocation', async (_req, res) => {
  const overfilled = await db.query(
    `SELECT a.centre_code, a.shift, COUNT(*) as allocated, c.total_seats,
            SUM(a.is_ground_floor) as ground_used, c.ground_floor_seats,
            SUM(a.scribe_assigned) as scribe_used, c.scribe_rooms
     FROM seat_allocations a
     JOIN centres c ON a.centre_code = c.centre_code
     GROUP BY a.centre_code, a.shift
     HAVING COUNT(*) > c.total_seats OR SUM(a.is_ground_floor) > c.ground_floor_seats OR SUM(a.scribe_assigned) > c.scribe_rooms`
  );
  const cancelledAlloc = await db.query(
    `SELECT a.candidate_id, a.centre_code FROM seat_allocations a JOIN centres c ON a.centre_code = c.centre_code WHERE c.cancelled = 1`
  );
  const accViolations = await db.query(
    `SELECT e.candidate_id FROM eligible_candidates e
     JOIN seat_allocations a ON e.candidate_id = a.candidate_id
     WHERE (e.needs_ground_floor = 1 AND a.is_ground_floor = 0)
        OR (e.needs_scribe = 1 AND a.scribe_assigned = 0)`
  );
  const totalAllocated = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM seat_allocations`);
  const totalEligible = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM eligible_candidates`);

  res.json({
    invariant2Holds: overfilled.rowCount === 0 && cancelledAlloc.rowCount === 0,
    invariant3AccessibilityHolds: accViolations.rowCount === 0,
    overfilledSlots: overfilled.rows,
    cancelledCentreAllocations: cancelledAlloc.rows,
    accessibilityViolations: accViolations.rows,
    totalAllocated: Number(totalAllocated.rows[0]?.cnt || 0),
    totalEligible: Number(totalEligible.rows[0]?.cnt || 0),
  });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`DELETE FROM eligible_candidates; DELETE FROM centres; DELETE FROM seat_allocations; DELETE FROM allocation_runs; DELETE FROM attendance; DELETE FROM outbox_events; DELETE FROM processed_events;`);
  res.json({ ok: true });
});

async function start() {
  await initDb();
  startOutboxRelay(db, 200);

  // Consume ApplicationFeePaid (BOTH v1 and v2 via upcasting — Scenario 17!)
  startEventConsumer({
    consumerGroup: 'allocation-service',
    eventTypes: [EVENT_TYPES.APPLICATION_FEE_PAID],
    handler: async (rawEvent) => {
      const ev = upcastApplicationFeePaidToV2(rawEvent);
      const p = ev.payload as unknown as Record<string, unknown>;
      await db.transaction(async (tx) => {
        const claimed = await claimEventIdempotently(tx, ev.eventId, 'allocation-service');
        if (!claimed) return;
        const prefs = (p.districtPrefs as string[]) || ['D01', 'D02', 'D03'];
        await tx.query(
          `INSERT INTO eligible_candidates (
             candidate_id, full_name, date_of_birth, phone, email,
             district_pref_1, district_pref_2, district_pref_3,
             needs_ground_floor, needs_scribe, photo_hash, applied_at, event_schema_version
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT(candidate_id) DO UPDATE SET
             photo_hash = excluded.photo_hash,
             event_schema_version = excluded.event_schema_version`,
          [
            String(p.candidateId),
            String(p.fullName || p.candidateId),
            String(p.dateOfBirth || '1998-01-01'),
            String(p.phone || ''),
            String(p.email || ''),
            prefs[0] || 'D01',
            prefs[1] || 'D02',
            prefs[2] || 'D03',
            p.needsGroundFloor ? 1 : 0,
            p.needsScribe ? 1 : 0,
            String(p.photoHash || ''),
            String(p.appliedAt || ev.occurredAt),
            rawEvent.schemaVersion,
          ]
        );
      });
    },
  });

  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[allocation-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[allocation-service] fatal:', err);
  process.exit(1);
});
