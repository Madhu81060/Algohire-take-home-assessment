import express from 'express';
import cors from 'cors';
import {
  createServiceDb,
  OUTBOX_DDL,
  claimEventIdempotently,
  startEventConsumer,
  fetchEvents,
  correlationMiddleware,
  authMiddleware,
  requireRoles,
  EVENT_TYPES,
  getVirtualNow,
  sha256,
  signQrToken,
  verifyQrToken,
  rankMeritList,
  type EventEnvelope,
} from '../../../packages/shared/src';

const PORT = Number(process.env.RESULTS_SERVICE_PORT || 4005);
const db = createServiceDb('results_service');

// In-memory read-through cache for peak 20L/hr lookup throughput (invalidated automatically on new revision or rebuild)
let hotCacheVersion = 0;
const candidateCache = new Map<string, { cacheVer: number; payload: unknown }>();

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS result_revisions (
      revision_number INTEGER PRIMARY KEY,
      key_version INTEGER NOT NULL,
      norm_version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      publish_at TEXT NOT NULL,
      published_at TEXT NOT NULL,
      merit_hash TEXT NOT NULL,
      candidate_count INTEGER NOT NULL,
      selected_count INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candidate_results (
      revision_number INTEGER NOT NULL,
      candidate_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      shift INTEGER NOT NULL,
      image_sha256 TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      norm_version INTEGER NOT NULL,
      provisional_raw_marks REAL NOT NULL,
      raw_marks REAL NOT NULL,
      normalised_marks REAL NOT NULL,
      wrong_count INTEGER NOT NULL,
      rank INTEGER NOT NULL,
      previous_rank INTEGER,
      selected INTEGER NOT NULL DEFAULT 0,
      department_id TEXT,
      changed_questions_json TEXT NOT NULL,
      selection_qr_token TEXT,
      selection_status TEXT NOT NULL, -- NOT_SELECTED | ACTIVE | SUPERSEDED | WITHDRAWN
      PRIMARY KEY (revision_number, candidate_id)
    );

    CREATE INDEX IF NOT EXISTS idx_cand_results_cid ON candidate_results (candidate_id, revision_number DESC);
    CREATE INDEX IF NOT EXISTS idx_cand_results_rank ON candidate_results (revision_number, rank ASC);
    CREATE INDEX IF NOT EXISTS idx_cand_results_qr ON candidate_results (selection_qr_token);
  `);
}

interface PublishedEntry {
  candidateId: string;
  fullName: string;
  dateOfBirth: string;
  phone: string;
  shift: number;
  imageSha256: string;
  keyVersion: number;
  normVersion: number;
  provisionalRawMarks: number;
  rawMarks: number;
  normalisedMarks: number;
  wrongCount: number;
  rank: number;
  selected: boolean;
  departmentId: string | null;
  changedQuestions: Array<{ qNo: number; from: string; to: string; deltaChange: number }>;
}

async function applyRevisionEvent(ev: EventEnvelope, skipIdempotencyCheck = false): Promise<string> {
  const p = ev.payload as unknown as {
    revisionNumber: number;
    keyVersion: number;
    normVersion: number;
    reason: string;
    publishAt: string;
    publishedAt: string;
    entries: PublishedEntry[];
  };

  // Re-rank deterministically to guarantee identical merit list during rebuilds (Scenario 18)
  const ranked = rankMeritList(p.entries);
  const meritHash = sha256(
    ranked
      .map((r) => `${r.rank}|${r.candidateId}|${r.normalisedMarks}|${r.wrongCount}|${r.selected ? 1 : 0}|${r.departmentId || ''}`)
      .join('\n')
  );

  await db.transaction(async (tx) => {
    if (!skipIdempotencyCheck) {
      const claimed = await claimEventIdempotently(tx, ev.eventId, 'results-service');
      if (!claimed) return;
    }

    // Fetch previous revision ranks to show exact rank changes & revoke superseded selection QRs (Invariant 7 & 8!)
    const prevRev = p.revisionNumber - 1;
    const prevRankMap = new Map<string, number>();
    if (prevRev >= 1) {
      const prevRows = await tx.query<{ candidate_id: string; rank: number }>(
        `SELECT candidate_id, rank FROM candidate_results WHERE revision_number = $1`,
        [prevRev]
      );
      for (const r of prevRows.rows) prevRankMap.set(r.candidate_id, Number(r.rank));

      // Mark prior revision's selection credentials as SUPERSEDED so old selection QRs show INVALID!
      await tx.query(
        `UPDATE candidate_results SET selection_status = 'SUPERSEDED'
         WHERE revision_number < $1 AND selection_status = 'ACTIVE'`,
        [p.revisionNumber]
      );
    }

    await tx.query(
      `INSERT INTO result_revisions (revision_number, key_version, norm_version, reason, publish_at, published_at, merit_hash, candidate_count, selected_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(revision_number) DO UPDATE SET
         merit_hash = excluded.merit_hash,
         candidate_count = excluded.candidate_count,
         selected_count = excluded.selected_count`,
      [
        p.revisionNumber,
        p.keyVersion,
        p.normVersion,
        p.reason,
        p.publishAt,
        p.publishedAt,
        meritHash,
        ranked.length,
        ranked.filter((r) => r.selected).length,
      ]
    );

    for (const r of ranked) {
      const selToken = r.selected
        ? signQrToken({
            type: 'SELECTION',
            id: `SEL-R${p.revisionNumber}-${r.candidateId}`,
            candidateId: r.candidateId,
            version: p.revisionNumber,
            issuedAt: p.publishedAt,
          })
        : null;

      await tx.query(
        `INSERT INTO candidate_results (
           revision_number, candidate_id, full_name, date_of_birth, shift, image_sha256,
           key_version, norm_version, provisional_raw_marks, raw_marks, normalised_marks,
           wrong_count, rank, previous_rank, selected, department_id, changed_questions_json,
           selection_qr_token, selection_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         ON CONFLICT(revision_number, candidate_id) DO NOTHING`,
        [
          p.revisionNumber,
          r.candidateId,
          r.fullName,
          r.dateOfBirth,
          r.shift,
          r.imageSha256,
          r.keyVersion,
          r.normVersion,
          r.provisionalRawMarks,
          r.rawMarks,
          r.normalisedMarks,
          r.wrongCount,
          r.rank,
          prevRankMap.get(r.candidateId) ?? null,
          r.selected ? 1 : 0,
          r.departmentId,
          JSON.stringify(r.changedQuestions || []),
          selToken,
          r.selected ? 'ACTIVE' : 'NOT_SELECTED',
        ]
      );
    }
  });

  hotCacheVersion += 1;
  candidateCache.clear();
  return meritHash;
}

/**
 * Invariant 6: Nobody sees any result before the announced publishAt minute!
 */
async function getLatestVisibleRevision(): Promise<Record<string, unknown> | null> {
  const nowIso = (await getVirtualNow()).toISOString();
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM result_revisions WHERE publish_at <= $1 ORDER BY revision_number DESC LIMIT 1`,
    [nowIso]
  );
  return res.rows[0] || null;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware('results-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'results-service', decoupledReadModel: true });
});

// List published (visible) revisions + upcoming scheduled publication minute
app.get('/results/revisions', async (_req, res) => {
  const nowIso = (await getVirtualNow()).toISOString();
  const visible = await db.query(
    `SELECT * FROM result_revisions WHERE publish_at <= $1 ORDER BY revision_number DESC`,
    [nowIso]
  );
  const upcoming = await db.query<{ revision_number: number; publish_at: string }>(
    `SELECT revision_number, publish_at FROM result_revisions WHERE publish_at > $1 ORDER BY revision_number ASC LIMIT 1`,
    [nowIso]
  );
  res.json({
    now: nowIso,
    visibleRevisions: visible.rows,
    nextScheduledPublication: upcoming.rows[0] || null,
  });
});

// High-throughput Candidate Result Lookup (Scenario 12: survives scoring-service going down!)
app.get('/results/:candidateId', authMiddleware(true), async (req, res) => {
  const { candidateId } = req.params;
  // Invariant 10: Candidates can only view their own result; Helpdesk can view mark explanation; Admin can view any
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10): Cannot view another candidate’s result.' });
  }

  const latestVisible = await getLatestVisibleRevision();
  if (!latestVisible) {
    const scheduled = await db.query<{ publish_at: string }>(
      `SELECT publish_at FROM result_revisions ORDER BY revision_number DESC LIMIT 1`
    );
    return res.status(404).json({
      published: false,
      message: 'Results are not live yet. Please check at the announced publication minute.',
      scheduledPublishAt: scheduled.rows[0]?.publish_at || null,
    });
  }

  const revNum = Number(latestVisible.revision_number);
  const cacheKey = `${revNum}:${candidateId}:${req.user?.role}`;
  const cached = candidateCache.get(cacheKey);
  if (cached && cached.cacheVer === hotCacheVersion) {
    return res.json(cached.payload);
  }

  const rows = await db.query<Record<string, unknown>>(
    `SELECT r.*, rev.reason as revision_reason, rev.publish_at, rev.merit_hash
     FROM candidate_results r
     JOIN result_revisions rev ON r.revision_number = rev.revision_number
     WHERE r.candidate_id = $1 AND rev.publish_at <= $2
     ORDER BY r.revision_number DESC`,
    [candidateId, (await getVirtualNow()).toISOString()]
  );

  if (rows.rowCount === 0) {
    return res.status(404).json({ error: 'Result not found for candidate' });
  }

  const current = rows.rows[0];
  const isHelpdesk = req.user?.role === 'HELPDESK';

  const payload = {
    published: true,
    revisionNumber: Number(current.revision_number),
    revisionReason: current.revision_reason,
    publishAt: current.publish_at,
    candidateId: current.candidate_id,
    fullName: isHelpdesk ? 'REDACTED_FOR_HELPDESK' : current.full_name,
    shift: Number(current.shift),
    provisionalRawMarks: Number(current.provisional_raw_marks),
    rawMarks: Number(current.raw_marks),
    normalisedMarks: Number(current.normalised_marks),
    wrongCount: Number(current.wrong_count),
    rank: Number(current.rank),
    previousRank: current.previous_rank !== null ? Number(current.previous_rank) : null,
    selected: Boolean(current.selected),
    departmentId: current.department_id,
    selectionQrToken: isHelpdesk ? null : current.selection_qr_token,
    selectionStatus: current.selection_status,
    lineage: {
      sheetImageSha256: current.image_sha256,
      answerKeyVersion: Number(current.key_version),
      normalisationVersion: Number(current.norm_version),
    },
    markChanges: JSON.parse(String(current.changed_questions_json || '[]')),
    revisionHistory: rows.rows.map((h) => ({
      revisionNumber: Number(h.revision_number),
      reason: h.revision_reason,
      rawMarks: Number(h.raw_marks),
      normalisedMarks: Number(h.normalised_marks),
      rank: Number(h.rank),
      selected: Boolean(h.selected),
      departmentId: h.department_id,
      publishAt: h.publish_at,
    })),
  };

  candidateCache.set(cacheKey, { cacheVer: hotCacheVersion, payload });
  res.json(payload);
});

// Public / Load-test Roll Number lookup (returns non-PII score + rank once published; fast read model!)
app.get('/public/results/:candidateId', async (req, res) => {
  const { candidateId } = req.params;
  const latestVisible = await getLatestVisibleRevision();
  if (!latestVisible) {
    return res.status(404).json({ published: false, message: 'Results not yet published' });
  }
  const revNum = Number(latestVisible.revision_number);
  const cacheKey = `pub:${revNum}:${candidateId}`;
  const cached = candidateCache.get(cacheKey);
  if (cached && cached.cacheVer === hotCacheVersion) {
    return res.json(cached.payload);
  }
  const row = await db.query<Record<string, unknown>>(
    `SELECT candidate_id, shift, raw_marks, normalised_marks, wrong_count, rank, selected, department_id, key_version, norm_version, image_sha256
     FROM candidate_results WHERE revision_number = $1 AND candidate_id = $2`,
    [revNum, candidateId]
  );
  if (row.rowCount === 0) return res.status(404).json({ error: 'Candidate not found in merit list' });
  const r = row.rows[0];
  const payload = {
    published: true,
    revisionNumber: revNum,
    reason: latestVisible.reason,
    candidateId: r.candidate_id,
    shift: Number(r.shift),
    rawMarks: Number(r.raw_marks),
    normalisedMarks: Number(r.normalised_marks),
    wrongCount: Number(r.wrong_count),
    rank: Number(r.rank),
    selected: Boolean(r.selected),
    departmentId: r.department_id,
    lineage: {
      sheetImageSha256: r.image_sha256,
      answerKeyVersion: Number(r.key_version),
      normalisationVersion: Number(r.norm_version),
    },
  };
  candidateCache.set(cacheKey, { cacheVer: hotCacheVersion, payload });
  res.json(payload);
});

// Merit List endpoint (Admin & Department scoped)
app.get('/merit-list', authMiddleware(true), async (req, res) => {
  const latestVisible = await getLatestVisibleRevision();
  if (!latestVisible) {
    return res.json({ published: false, revisionNumber: 0, entries: [], meritHash: null });
  }
  const revNum = req.query.revision ? Number(req.query.revision) : Number(latestVisible.revision_number);
  const limit = Math.min(500, Number(req.query.limit || 100));

  let rows;
  if (req.user?.role === 'DEPARTMENT') {
    rows = await db.query(
      `SELECT candidate_id, full_name, shift, raw_marks, normalised_marks, wrong_count, rank, previous_rank, selected, department_id, selection_status
       FROM candidate_results WHERE revision_number = $1 AND selected = 1 AND department_id = $2
       ORDER BY rank ASC LIMIT $3`,
      [revNum, req.user.departmentId, limit]
    );
  } else {
    rows = await db.query(
      `SELECT candidate_id, shift, raw_marks, normalised_marks, wrong_count, rank, previous_rank, selected, department_id, selection_status, key_version, norm_version
       FROM candidate_results WHERE revision_number = $1
       ORDER BY rank ASC LIMIT $2`,
      [revNum, limit]
    );
  }

  const revMeta = await db.query(`SELECT * FROM result_revisions WHERE revision_number = $1`, [revNum]);
  res.json({
    published: true,
    revision: revMeta.rows[0] || latestVisible,
    entries: rows.rows,
  });
});

// Invariant 8: Public Selection QR Verification (superseded selections show INVALID!)
app.get('/selections/verify', async (req, res) => {
  const token = String(req.query.token || '');
  if (!token) return res.status(400).json({ valid: false, error: 'Missing selection QR token' });

  const sig = verifyQrToken(token);
  if (!sig.valid || !sig.payload) {
    return res.json({ valid: false, status: 'TAMPERED_SIGNATURE' });
  }
  const row = await db.query<Record<string, unknown>>(
    `SELECT revision_number, candidate_id, rank, department_id, selection_status
     FROM candidate_results WHERE selection_qr_token = $1`,
    [token]
  );
  if (row.rowCount === 0) return res.json({ valid: false, status: 'UNKNOWN' });
  const r = row.rows[0];
  const valid = r.selection_status === 'ACTIVE';
  res.json({
    valid,
    status: r.selection_status,
    revisionNumber: Number(r.revision_number),
    candidateId: r.candidate_id,
    rank: Number(r.rank),
    departmentId: r.department_id,
  });
});

// ============================================================
// SCENARIO 18: Delete Merit List & Rebuild Exactly from History
// ============================================================
app.delete('/admin/merit-list', authMiddleware(true), requireRoles('ADMIN'), async (_req, res) => {
  const before = await db.query<{ revision_number: number; merit_hash: string }>(
    `SELECT revision_number, merit_hash FROM result_revisions ORDER BY revision_number DESC LIMIT 1`
  );
  await db.exec(`DELETE FROM candidate_results; DELETE FROM result_revisions;`);
  hotCacheVersion += 1;
  candidateCache.clear();
  res.json({
    deleted: true,
    previousRevision: before.rows[0]?.revision_number || 0,
    previousMeritHash: before.rows[0]?.merit_hash || null,
  });
});

app.post('/admin/merit-list/rebuild', authMiddleware(true), requireRoles('ADMIN'), async (_req, res) => {
  await db.exec(`DELETE FROM candidate_results; DELETE FROM result_revisions;`);
  const allEvents = await fetchEvents({ sinceSeq: 0, limit: 5000 });
  const relevant = allEvents.events.filter(
    (e) =>
      e.envelope.eventType === EVENT_TYPES.RESULT_PUBLISHED ||
      e.envelope.eventType === EVENT_TYPES.RESULT_REVISION_PUBLISHED
  );

  let lastHash: string | null = null;
  for (const item of relevant) {
    lastHash = await applyRevisionEvent(item.envelope, true);
  }

  const count = await db.query<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM candidate_results`);
  res.json({
    rebuilt: true,
    replayedEvents: relevant.length,
    totalResultRows: Number(count.rows[0]?.cnt || 0),
    rebuiltMeritHash: lastHash,
  });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`DELETE FROM candidate_results; DELETE FROM result_revisions; DELETE FROM outbox_events; DELETE FROM processed_events;`);
  hotCacheVersion += 1;
  candidateCache.clear();
  res.json({ ok: true });
});

async function start() {
  await initDb();

  startEventConsumer({
    consumerGroup: 'results-service',
    eventTypes: [EVENT_TYPES.RESULT_PUBLISHED, EVENT_TYPES.RESULT_REVISION_PUBLISHED],
    handler: async (ev) => {
      await applyRevisionEvent(ev, false);
    },
  });

  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[results-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[results-service] fatal:', err);
  process.exit(1);
});
