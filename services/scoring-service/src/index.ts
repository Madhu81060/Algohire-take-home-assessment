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
  putObject,
  EVENT_TYPES,
  newId,
  sha256,
  getVirtualNow,
  scoreSheetAgainstKey,
  computeNormalisation,
  rankMeritList,
  type AnswerKeyQuestion,
  type ShiftScoreRow,
} from '../../../packages/shared/src';

const PORT = Number(process.env.SCORING_SERVICE_PORT || 4004);
const db = createServiceDb('scoring_service');

async function initDb() {
  await db.exec(`
    ${OUTBOX_DDL}

    CREATE TABLE IF NOT EXISTS upload_sessions (
      session_id TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL,
      batch_hash TEXT UNIQUE NOT NULL,
      total_chunks INTEGER NOT NULL,
      status TEXT NOT NULL, -- IN_PROGRESS | COMPLETED
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS upload_chunks (
      session_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      sheets_json TEXT NOT NULL,
      uploaded_at TEXT NOT NULL,
      PRIMARY KEY (session_id, chunk_index)
    );

    CREATE TABLE IF NOT EXISTS candidate_attendance_proj (
      candidate_id TEXT NOT NULL,
      shift INTEGER NOT NULL,
      status TEXT NOT NULL, -- PRESENT | ABSENT
      synced_at TEXT NOT NULL,
      PRIMARY KEY (candidate_id, shift)
    );

    CREATE TABLE IF NOT EXISTS candidate_info_proj (
      candidate_id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      phone TEXT NOT NULL,
      shift INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS answer_sheets (
      sheet_id TEXT PRIMARY KEY,
      candidate_id TEXT UNIQUE NOT NULL,
      shift INTEGER NOT NULL,
      hub_id TEXT NOT NULL,
      batch_hash TEXT NOT NULL,
      image_key TEXT NOT NULL,
      image_sha256 TEXT NOT NULL,
      status TEXT NOT NULL, -- UPLOADED | NEEDS_REVIEW | CORRUPT_DLQ | FLAGGED_ABSENT | SCORED
      answers_json TEXT,
      unreadable_reason TEXT,
      scored_key_version INTEGER,
      raw_marks REAL,
      correct_count INTEGER,
      wrong_count INTEGER,
      blank_count INTEGER,
      score_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS score_history (
      id TEXT PRIMARY KEY,
      sheet_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      shift INTEGER NOT NULL,
      image_sha256 TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      raw_marks REAL NOT NULL,
      correct_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      blank_count INTEGER NOT NULL,
      breakdown_json TEXT NOT NULL,
      scored_at TEXT NOT NULL,
      UNIQUE (candidate_id, key_version)
    );

    CREATE TABLE IF NOT EXISTS corrupt_sheet_alerts (
      alert_id TEXT PRIMARY KEY,
      sheet_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      hub_id TEXT NOT NULL,
      error_message TEXT NOT NULL,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS answer_keys (
      key_id TEXT PRIMARY KEY,
      shift INTEGER NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL, -- PROVISIONAL | REVISED | FINAL
      questions_json TEXT NOT NULL,
      reason TEXT,
      published_at TEXT NOT NULL,
      UNIQUE (shift, version)
    );

    CREATE TABLE IF NOT EXISTS objections (
      objection_id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL,
      shift INTEGER NOT NULL,
      q_no INTEGER NOT NULL,
      claimed_option TEXT NOT NULL,
      rationale TEXT NOT NULL,
      fee_inr INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL, -- FILED | UPHELD | REJECTED
      refund_status TEXT NOT NULL DEFAULT 'NONE', -- NONE | REFUNDED
      refund_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE (candidate_id, shift, q_no)
    );

    CREATE TABLE IF NOT EXISTS objection_refunds (
      refund_id TEXT PRIMARY KEY,
      objection_id TEXT UNIQUE NOT NULL,
      candidate_id TEXT NOT NULL,
      amount_inr INTEGER NOT NULL DEFAULT 100,
      refunded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS normalisation_runs (
      norm_version INTEGER PRIMARY KEY,
      key_version INTEGER NOT NULL,
      overall_mean REAL NOT NULL,
      overall_std_dev REAL NOT NULL,
      shift_stats_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS normalised_scores (
      norm_version INTEGER NOT NULL,
      candidate_id TEXT NOT NULL,
      shift INTEGER NOT NULL,
      image_sha256 TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      raw_marks REAL NOT NULL,
      normalised_marks REAL NOT NULL,
      wrong_count INTEGER NOT NULL,
      rank_preview INTEGER NOT NULL,
      PRIMARY KEY (norm_version, candidate_id)
    );

    CREATE TABLE IF NOT EXISTS published_revisions_meta (
      revision_number INTEGER PRIMARY KEY,
      key_version INTEGER NOT NULL,
      norm_version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      publish_at TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
  `);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(correlationMiddleware('scoring-service'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'scoring-service' });
});

// ============================================================
// SCENARIO 7: Resumable Chunked Hub Uploads + Batch Deduplication
// ============================================================
app.post('/scans/sessions', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (req, res) => {
  const { hubId, batchHash, totalChunks } = req.body as {
    hubId: string;
    batchHash: string;
    totalChunks: number;
  };
  const nowIso = (await getVirtualNow()).toISOString();

  const existing = await db.query<Record<string, unknown>>(
    `SELECT * FROM upload_sessions WHERE batch_hash = $1`,
    [batchHash]
  );

  if (existing.rowCount > 0) {
    const sess = existing.rows[0];
    const chunks = await db.query<{ chunk_index: number }>(
      `SELECT chunk_index FROM upload_chunks WHERE session_id = $1 ORDER BY chunk_index ASC`,
      [sess.session_id]
    );
    return res.json({
      sessionId: sess.session_id,
      status: sess.status,
      duplicateBatch: sess.status === 'COMPLETED',
      resumed: sess.status === 'IN_PROGRESS',
      uploadedChunks: chunks.rows.map((c) => Number(c.chunk_index)),
      totalChunks: Number(sess.total_chunks),
    });
  }

  const sessionId = newId('UPL');
  await db.query(
    `INSERT INTO upload_sessions (session_id, hub_id, batch_hash, total_chunks, status, created_at)
     VALUES ($1,$2,$3,$4,'IN_PROGRESS',$5)`,
    [sessionId, hubId, batchHash, totalChunks, nowIso]
  );

  res.status(201).json({
    sessionId,
    status: 'IN_PROGRESS',
    duplicateBatch: false,
    resumed: false,
    uploadedChunks: [],
    totalChunks,
  });
});

app.put('/scans/sessions/:sessionId/chunks/:chunkIndex', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (req, res) => {
  const { sessionId } = req.params;
  const chunkIndex = Number(req.params.chunkIndex);
  const { sheets } = req.body as {
    sheets: Array<{
      candidateId: string;
      shift: number;
      answers?: Record<string, string>;
      unreadable?: boolean;
      unreadableReason?: string;
      corrupt?: boolean;
      rawImageBase64?: string;
    }>;
  };

  const sess = await db.query<{ status: string; total_chunks: number }>(
    `SELECT status, total_chunks FROM upload_sessions WHERE session_id = $1`,
    [sessionId]
  );
  if (sess.rowCount === 0) return res.status(404).json({ error: 'Upload session not found' });
  if (sess.rows[0].status === 'COMPLETED') {
    return res.json({ ok: true, alreadyCompleted: true });
  }

  const nowIso = (await getVirtualNow()).toISOString();
  await db.query(
    `INSERT INTO upload_chunks (session_id, chunk_index, sheets_json, uploaded_at)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT(session_id, chunk_index) DO NOTHING`,
    [sessionId, chunkIndex, JSON.stringify(sheets), nowIso]
  );

  const count = await db.query<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM upload_chunks WHERE session_id = $1`,
    [sessionId]
  );
  res.json({
    ok: true,
    sessionId,
    chunkIndex,
    receivedChunks: Number(count.rows[0]?.cnt || 0),
    totalChunks: Number(sess.rows[0].total_chunks),
  });
});

app.post('/scans/sessions/:sessionId/complete', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (req, res) => {
  const { sessionId } = req.params;
  const sessRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM upload_sessions WHERE session_id = $1`,
    [sessionId]
  );
  if (sessRes.rowCount === 0) return res.status(404).json({ error: 'Session not found' });
  const sess = sessRes.rows[0];
  if (sess.status === 'COMPLETED') {
    return res.json({ ok: true, duplicateBatch: true, ingestedSheets: 0, skippedDuplicates: 0 });
  }

  const chunkRows = await db.query<{ chunk_index: number; sheets_json: string }>(
    `SELECT chunk_index, sheets_json FROM upload_chunks WHERE session_id = $1 ORDER BY chunk_index ASC`,
    [sessionId]
  );
  if (chunkRows.rowCount < Number(sess.total_chunks)) {
    return res.status(409).json({
      error: `Incomplete upload: received ${chunkRows.rowCount}/${sess.total_chunks} chunks. Resume missing chunks first.`,
      receivedChunks: chunkRows.rows.map((c) => Number(c.chunk_index)),
    });
  }

  const nowIso = (await getVirtualNow()).toISOString();
  let ingestedSheets = 0;
  let skippedDuplicates = 0;
  let flaggedAbsent = 0;
  let sentToReview = 0;
  let enqueuedForScoring = 0;

  const jobsToEnqueue: Array<{ sheetId: string; candidateId: string; shift: number; corrupt: boolean }> = [];

  for (const ch of chunkRows.rows) {
    const sheets = JSON.parse(ch.sheets_json) as Array<{
      candidateId: string;
      shift: number;
      answers?: Record<string, string>;
      unreadable?: boolean;
      unreadableReason?: string;
      corrupt?: boolean;
      rawImageBase64?: string;
    }>;

    for (const s of sheets) {
      const existingSheet = await db.query<{ sheet_id: string }>(
        `SELECT sheet_id FROM answer_sheets WHERE candidate_id = $1`,
        [s.candidateId]
      );
      if (existingSheet.rowCount > 0) {
        skippedDuplicates += 1;
        continue;
      }

      const sheetId = `SHT-${s.candidateId}`;
      const imageBytes = s.corrupt
        ? Buffer.from('CORRUPT_OMR_BYTES_INVALID_HEADER_0xDEAD', 'utf8')
        : s.rawImageBase64
          ? Buffer.from(s.rawImageBase64, 'base64')
          : Buffer.from(`VALID_OMR_IMAGE:${s.candidateId}:SHIFT_${s.shift}:${JSON.stringify(s.answers || {})}`, 'utf8');
      const imageKey = `sheets/shift-${s.shift}/${sheetId}.bin`;
      const stored = await putObject(imageKey, imageBytes, 'application/octet-stream');

      // Check attendance projection (Scenario 15)
      const att = await db.query<{ status: string }>(
        `SELECT status FROM candidate_attendance_proj WHERE candidate_id = $1 AND shift = $2`,
        [s.candidateId, s.shift]
      );
      const isAbsent = att.rowCount > 0 && att.rows[0].status === 'ABSENT';

      let initialStatus = 'UPLOADED';
      if (isAbsent) {
        initialStatus = 'FLAGGED_ABSENT';
        flaggedAbsent += 1;
      } else if (s.unreadable && !s.corrupt) {
        initialStatus = 'NEEDS_REVIEW';
        sentToReview += 1;
      }

      await db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO answer_sheets (
             sheet_id, candidate_id, shift, hub_id, batch_hash, image_key, image_sha256,
             status, answers_json, unreadable_reason, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
           ON CONFLICT(candidate_id) DO NOTHING`,
          [
            sheetId,
            s.candidateId,
            s.shift,
            String(sess.hub_id),
            String(sess.batch_hash),
            imageKey,
            stored.sha256,
            initialStatus,
            s.answers ? JSON.stringify(s.answers) : null,
            s.unreadableReason || (s.unreadable ? 'Low OMR bubble contrast / skewed scan' : null),
            nowIso,
          ]
        );

        await insertOutboxEvent(tx, 'scoring-service', {
          eventType: initialStatus === 'NEEDS_REVIEW' ? EVENT_TYPES.SHEET_FLAGGED_FOR_REVIEW : EVENT_TYPES.SHEET_UPLOADED,
          schemaVersion: 1,
          aggregateId: sheetId,
          correlationId: req.correlationId,
          payload: {
            sheetId,
            candidateId: s.candidateId,
            shift: s.shift,
            hubId: sess.hub_id,
            imageSha256: stored.sha256,
            status: initialStatus,
          },
        });
      });

      ingestedSheets += 1;
      if (initialStatus === 'UPLOADED') {
        jobsToEnqueue.push({ sheetId, candidateId: s.candidateId, shift: s.shift, corrupt: Boolean(s.corrupt) });
      }
    }
  }

  await db.query(`UPDATE upload_sessions SET status = 'COMPLETED', completed_at = $1 WHERE session_id = $2`, [
    nowIso,
    sessionId,
  ]);

  // Enqueue scoring jobs for uploaded sheets (including corrupt ones so worker moves them to DLQ without blocking!)
  const latestKeyByShift = new Map<number, number>();
  const keyRows = await db.query<{ shift: number; max_ver: number }>(
    `SELECT shift, MAX(version) as max_ver FROM answer_keys GROUP BY shift`
  );
  for (const k of keyRows.rows) latestKeyByShift.set(Number(k.shift), Number(k.max_ver));

  for (const job of jobsToEnqueue) {
    const keyVer = latestKeyByShift.get(job.shift) || 1;
    await enqueueJob({
      queue: 'scoring',
      jobId: `score:${job.sheetId}:k${keyVer}`,
      priority: 5,
      correlationId: req.correlationId,
      payload: {
        sheetId: job.sheetId,
        candidateId: job.candidateId,
        shift: job.shift,
        keyVersion: keyVer,
        corrupt: job.corrupt,
      },
    });
    enqueuedForScoring += 1;
  }

  res.json({
    ok: true,
    sessionId,
    ingestedSheets,
    skippedDuplicates,
    flaggedAbsent,
    sentToReview,
    enqueuedForScoring,
  });
});

// ============================================================
// SCENARIO 8: Human Review Queue for Unreadable Sheets
// ============================================================
app.get('/review-queue', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (_req, res) => {
  const rows = await db.query(
    `SELECT sheet_id, candidate_id, shift, hub_id, image_key, image_sha256, unreadable_reason, created_at
     FROM answer_sheets WHERE status = 'NEEDS_REVIEW' ORDER BY created_at ASC`
  );
  const alerts = await db.query(
    `SELECT * FROM corrupt_sheet_alerts ORDER BY created_at DESC LIMIT 50`
  );
  const absentFlagged = await db.query(
    `SELECT sheet_id, candidate_id, shift, hub_id, updated_at FROM answer_sheets WHERE status = 'FLAGGED_ABSENT'`
  );
  res.json({
    pendingReviewCount: rows.rowCount,
    reviewQueue: rows.rows,
    corruptAlerts: alerts.rows,
    absentFlagged: absentFlagged.rows,
  });
});

app.post('/review-queue/:sheetId/resolve', authMiddleware(true), requireRoles('ADMIN', 'REVIEWER'), async (req, res) => {
  const { sheetId } = req.params;
  const { answers } = req.body as { answers: Record<string, string> };
  const sheetRes = await db.query<{ candidate_id: string; shift: number; status: string }>(
    `SELECT candidate_id, shift, status FROM answer_sheets WHERE sheet_id = $1`,
    [sheetId]
  );
  if (sheetRes.rowCount === 0) return res.status(404).json({ error: 'Sheet not found' });
  const sheet = sheetRes.rows[0];
  const nowIso = (await getVirtualNow()).toISOString();

  await db.query(
    `UPDATE answer_sheets SET answers_json = $1, status = 'UPLOADED', unreadable_reason = NULL, updated_at = $2
     WHERE sheet_id = $3`,
    [JSON.stringify(answers), nowIso, sheetId]
  );

  const keyRow = await db.query<{ max_ver: number }>(
    `SELECT MAX(version) as max_ver FROM answer_keys WHERE shift = $1`,
    [sheet.shift]
  );
  const keyVersion = Number(keyRow.rows[0]?.max_ver || 1);

  await enqueueJob({
    queue: 'scoring',
    jobId: `score:${sheetId}:k${keyVersion}:reviewed`,
    priority: 2, // High priority so reviewed sheets finish promptly
    correlationId: req.correlationId,
    payload: {
      sheetId,
      candidateId: sheet.candidate_id,
      shift: Number(sheet.shift),
      keyVersion,
    },
  });

  res.json({ ok: true, sheetId, status: 'REQUEUED_FOR_SCORING', keyVersion });
});

// ============================================================
// INTERNAL WORKER ENDPOINTS (Scoring execution & Corrupt DLQ)
// ============================================================
app.post('/internal/scoring/execute', async (req, res) => {
  const { sheetId, keyVersion } = req.body as { sheetId: string; keyVersion: number };
  const sheetRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM answer_sheets WHERE sheet_id = $1`,
    [sheetId]
  );
  if (sheetRes.rowCount === 0) return res.status(404).json({ error: 'Sheet not found' });
  const sheet = sheetRes.rows[0];

  if (sheet.status === 'FLAGGED_ABSENT') {
    return res.json({ skipped: true, reason: 'FLAGGED_ABSENT' });
  }

  // Check if sheet is corrupt (Scenario 16)
  if (String(sheet.answers_json || '') === '' && sheet.status !== 'NEEDS_REVIEW') {
    return res.status(422).json({ corrupt: true, error: 'Corrupt OMR sheet payload: unreadable binary header' });
  }

  const keyRes = await db.query<{ questions_json: string }>(
    `SELECT questions_json FROM answer_keys WHERE shift = $1 AND version = $2`,
    [sheet.shift, keyVersion]
  );
  if (keyRes.rowCount === 0) {
    return res.status(409).json({ error: `Answer key v${keyVersion} for shift ${sheet.shift} not published yet` });
  }

  // Idempotent guard: if already scored against this exact keyVersion, skip without double-scoring! (Invariant 4)
  const existingHist = await db.query(
    `SELECT id FROM score_history WHERE candidate_id = $1 AND key_version = $2`,
    [sheet.candidate_id, keyVersion]
  );
  if (existingHist.rowCount > 0) {
    return res.json({ ok: true, idempotentSkip: true });
  }

  const questions = JSON.parse(keyRes.rows[0].questions_json) as AnswerKeyQuestion[];
  const answers = JSON.parse(String(sheet.answers_json || '{}')) as Record<string, string>;
  const scored = scoreSheetAgainstKey(answers, questions);
  const nowIso = (await getVirtualNow()).toISOString();

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO score_history (id, sheet_id, candidate_id, shift, image_sha256, key_version, raw_marks, correct_count, wrong_count, blank_count, breakdown_json, scored_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(candidate_id, key_version) DO NOTHING`,
      [
        newId('SCR'),
        sheetId,
        String(sheet.candidate_id),
        Number(sheet.shift),
        String(sheet.image_sha256),
        keyVersion,
        scored.rawMarks,
        scored.correctCount,
        scored.wrongCount,
        scored.blankCount,
        JSON.stringify(scored.questionBreakdown),
        nowIso,
      ]
    );

    await tx.query(
      `UPDATE answer_sheets
       SET status = 'SCORED', scored_key_version = $1, raw_marks = $2, correct_count = $3, wrong_count = $4, blank_count = $5,
           score_count = score_count + 1, updated_at = $6
       WHERE sheet_id = $7`,
      [keyVersion, scored.rawMarks, scored.correctCount, scored.wrongCount, scored.blankCount, nowIso, sheetId]
    );

    await insertOutboxEvent(tx, 'scoring-service', {
      eventType: EVENT_TYPES.SHEET_SCORED,
      schemaVersion: 1,
      aggregateId: String(sheet.candidate_id),
      correlationId: req.correlationId,
      payload: {
        sheetId,
        candidateId: sheet.candidate_id,
        shift: sheet.shift,
        imageSha256: sheet.image_sha256,
        keyVersion,
        rawMarks: scored.rawMarks,
        wrongCount: scored.wrongCount,
      },
    });
  });

  res.json({ ok: true, sheetId, keyVersion, rawMarks: scored.rawMarks });
});

app.post('/internal/scoring/corrupt-alert', async (req, res) => {
  const { sheetId, candidateId, errorMessage } = req.body as {
    sheetId: string;
    candidateId: string;
    errorMessage: string;
  };
  const nowIso = (await getVirtualNow()).toISOString();
  const sheetRes = await db.query<{ hub_id: string }>(`SELECT hub_id FROM answer_sheets WHERE sheet_id = $1`, [sheetId]);
  const hubId = sheetRes.rows[0]?.hub_id || 'UNKNOWN';
  const alertId = newId('ALRT');

  await db.transaction(async (tx) => {
    await tx.query(`UPDATE answer_sheets SET status = 'CORRUPT_DLQ', updated_at = $1 WHERE sheet_id = $2`, [nowIso, sheetId]);
    await tx.query(
      `INSERT INTO corrupt_sheet_alerts (alert_id, sheet_id, candidate_id, hub_id, error_message, acknowledged, created_at)
       VALUES ($1,$2,$3,$4,$5,0,$6)`,
      [alertId, sheetId, candidateId, hubId, errorMessage, nowIso]
    );
    await insertOutboxEvent(tx, 'scoring-service', {
      eventType: EVENT_TYPES.SHEET_CORRUPT_ALERT,
      schemaVersion: 1,
      aggregateId: sheetId,
      correlationId: req.correlationId,
      payload: { alertId, sheetId, candidateId, hubId, errorMessage, createdAt: nowIso },
    });
  });

  res.json({ ok: true, alertId });
});

// ============================================================
// SCENARIO 10: Versioned Answer Keys + Event-Driven Re-Scoring Saga
// ============================================================
app.post('/answer-keys', authMiddleware(true), requireRoles('ADMIN', 'EXPERT'), async (req, res) => {
  const { shift, version, status, questions, reason } = req.body as {
    shift: number;
    version: number;
    status: 'PROVISIONAL' | 'REVISED' | 'FINAL';
    questions: AnswerKeyQuestion[];
    reason?: string;
  };
  const nowIso = (await getVirtualNow()).toISOString();
  const keyId = `KEY-S${shift}-V${version}`;

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO answer_keys (key_id, shift, version, status, questions_json, reason, published_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT(shift, version) DO UPDATE SET
         status = excluded.status,
         questions_json = excluded.questions_json,
         reason = excluded.reason,
         published_at = excluded.published_at`,
      [keyId, shift, version, status, JSON.stringify(questions), reason || `${status} answer key v${version}`, nowIso]
    );

    if (version > 1 || status === 'REVISED' || status === 'FINAL') {
      await insertOutboxEvent(tx, 'scoring-service', {
        eventType: EVENT_TYPES.REVISED_KEY_PUBLISHED,
        schemaVersion: 1,
        aggregateId: keyId,
        correlationId: req.correlationId,
        payload: { keyId, shift, version, status, reason, publishedAt: nowIso },
      });
    }
  });

  // Trigger re-scoring of all valid sheets in this shift against the new key version!
  const sheets = await db.query<{ sheet_id: string; candidate_id: string }>(
    `SELECT sheet_id, candidate_id FROM answer_sheets
     WHERE shift = $1 AND status IN ('UPLOADED', 'SCORED')`,
    [shift]
  );

  let enqueued = 0;
  for (const s of sheets.rows) {
    await enqueueJob({
      queue: 'scoring',
      jobId: `rescore:${s.sheet_id}:k${version}`,
      priority: 3,
      correlationId: req.correlationId,
      payload: {
        sheetId: s.sheet_id,
        candidateId: s.candidate_id,
        shift,
        keyVersion: version,
      },
    });
    enqueued += 1;
  }

  res.status(201).json({ keyId, shift, version, status, rescoringJobsEnqueued: enqueued });
});

app.get('/answer-keys', async (_req, res) => {
  const rows = await db.query(`SELECT * FROM answer_keys ORDER BY shift ASC, version ASC`);
  res.json({
    keys: rows.rows.map((r) => ({
      ...r,
      questions: JSON.parse(String(r.questions_json)),
    })),
  });
});

// ============================================================
// SCENARIO 9: Objections & Exact-Once ₹100 Refunds
// ============================================================
app.post('/objections', authMiddleware(true), async (req, res) => {
  const { candidateId, shift, qNo, claimedOption, rationale } = req.body as {
    candidateId: string;
    shift: number;
    qNo: number;
    claimedOption: string;
    rationale: string;
  };
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10)' });
  }
  const existing = await db.query(
    `SELECT * FROM objections WHERE candidate_id = $1 AND shift = $2 AND q_no = $3`,
    [candidateId, shift, qNo]
  );
  if (existing.rowCount > 0) {
    return res.json({ duplicate: true, objection: existing.rows[0] });
  }

  const objectionId = newId('OBJ');
  const nowIso = (await getVirtualNow()).toISOString();
  await db.query(
    `INSERT INTO objections (objection_id, candidate_id, shift, q_no, claimed_option, rationale, fee_inr, status, refund_status, refund_count, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,100,'FILED','NONE',0,$7)`,
    [objectionId, candidateId, shift, qNo, claimedOption, rationale, nowIso]
  );

  res.status(201).json({ objectionId, candidateId, shift, qNo, feeInr: 100, status: 'FILED' });
});

app.get('/objections', authMiddleware(true), async (req, res) => {
  if (req.user?.role === 'CANDIDATE') {
    const rows = await db.query(`SELECT * FROM objections WHERE candidate_id = $1 ORDER BY created_at DESC`, [
      req.user.candidateId,
    ]);
    return res.json({ objections: rows.rows });
  }
  const rows = await db.query(`SELECT * FROM objections ORDER BY created_at DESC LIMIT 500`);
  const summary = await db.query<{ status: string; cnt: number; refunded: number }>(
    `SELECT status, COUNT(*) as cnt, SUM(refund_count) as refunded FROM objections GROUP BY status`
  );
  res.json({ objections: rows.rows, summary: summary.rows });
});

app.post('/objections/:objectionId/adjudicate', authMiddleware(true), requireRoles('ADMIN', 'EXPERT'), async (req, res) => {
  const objectionId = String(req.params.objectionId);
  const { decision } = req.body as { decision: 'UPHELD' | 'REJECTED' };
  const nowIso = (await getVirtualNow()).toISOString();

  let refundedNow = false;
  await db.transaction(async (tx) => {
    const objRes = await tx.query<Record<string, unknown>>(
      `SELECT * FROM objections WHERE objection_id = $1`,
      [objectionId]
    );
    if (objRes.rowCount === 0) throw new Error('Objection not found');
    const obj = objRes.rows[0];

    if (decision === 'UPHELD') {
      // Exact-once refund guarantee via UNIQUE(objection_id) in objection_refunds!
      const refCheck = await tx.query(`SELECT refund_id FROM objection_refunds WHERE objection_id = $1`, [objectionId]);
      if (refCheck.rowCount === 0) {
        const refundId = newId('REF');
        await tx.query(
          `INSERT INTO objection_refunds (refund_id, objection_id, candidate_id, amount_inr, refunded_at)
           VALUES ($1,$2,$3,100,$4)`,
          [refundId, objectionId, String(obj.candidate_id), nowIso]
        );
        await tx.query(
          `UPDATE objections SET status = 'UPHELD', refund_status = 'REFUNDED', refund_count = 1, resolved_at = $1
           WHERE objection_id = $2`,
          [nowIso, objectionId]
        );
        refundedNow = true;
        await insertOutboxEvent(tx, 'scoring-service', {
          eventType: EVENT_TYPES.OBJECTION_RESOLVED,
          schemaVersion: 1,
          aggregateId: objectionId,
          correlationId: req.correlationId,
          payload: {
            objectionId,
            candidateId: obj.candidate_id,
            decision: 'UPHELD',
            refundId,
            refundAmountInr: 100,
          },
        });
      }
    } else {
      await tx.query(
        `UPDATE objections SET status = 'REJECTED', resolved_at = $1 WHERE objection_id = $2 AND status = 'FILED'`,
        [nowIso, objectionId]
      );
    }
  });

  const updated = await db.query(`SELECT * FROM objections WHERE objection_id = $1`, [objectionId]);
  res.json({ ok: true, refundedNow, objection: updated.rows[0] });
});

// Bulk adjudicate objections by (shift, qNo)
app.post('/objections/adjudicate-question', authMiddleware(true), requireRoles('ADMIN', 'EXPERT'), async (req, res) => {
  const { shift, qNo, decision } = req.body as { shift: number; qNo: number; decision: 'UPHELD' | 'REJECTED' };
  const nowIso = (await getVirtualNow()).toISOString();
  const matching = await db.query<Record<string, unknown>>(
    `SELECT * FROM objections WHERE shift = $1 AND q_no = $2`,
    [shift, qNo]
  );

  let refundedCount = 0;
  await db.transaction(async (tx) => {
    for (const obj of matching.rows) {
      const objectionId = String(obj.objection_id);
      if (decision === 'UPHELD') {
        const refCheck = await tx.query(`SELECT refund_id FROM objection_refunds WHERE objection_id = $1`, [objectionId]);
        if (refCheck.rowCount === 0) {
          await tx.query(
            `INSERT INTO objection_refunds (refund_id, objection_id, candidate_id, amount_inr, refunded_at)
             VALUES ($1,$2,$3,100,$4)`,
            [newId('REF'), objectionId, String(obj.candidate_id), nowIso]
          );
          await tx.query(
            `UPDATE objections SET status = 'UPHELD', refund_status = 'REFUNDED', refund_count = 1, resolved_at = $1
             WHERE objection_id = $2`,
            [nowIso, objectionId]
          );
          refundedCount += 1;
        }
      } else {
        await tx.query(
          `UPDATE objections SET status = 'REJECTED', resolved_at = $1 WHERE objection_id = $2 AND status = 'FILED'`,
          [nowIso, objectionId]
        );
      }
    }
  });

  res.json({ ok: true, matched: matching.rowCount, newlyRefunded: refundedCount, decision });
});

// ============================================================
// SCENARIO 10, 12, 14: Normalisation & Atomic Result Publication
// ============================================================
app.post('/normalisation/run', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const { keyVersion, reason = 'Standard shift normalisation', shiftMeanOverrides } = req.body as {
    keyVersion: number;
    reason?: string;
    shiftMeanOverrides?: Record<number, number>;
  };

  // Invariant 6 & Scenario 8 gate: Normalisation MUST wait if any readable sheet is still NEEDS_REVIEW or unscored!
  const pendingReview = await db.query<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM answer_sheets WHERE status = 'NEEDS_REVIEW'`
  );
  if (Number(pendingReview.rows[0]?.cnt || 0) > 0) {
    return res.status(409).json({
      error: `Invariant 6 Gate Blocked: ${pendingReview.rows[0].cnt} sheets are still in Human Review Queue. Resolve them before final normalisation.`,
    });
  }

  const unscored = await db.query<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM answer_sheets WHERE status IN ('UPLOADED', 'SCORED') AND (scored_key_version IS NULL OR scored_key_version < $1)`,
    [keyVersion]
  );
  if (Number(unscored.rows[0]?.cnt || 0) > 0) {
    return res.status(409).json({
      error: `Invariant 6 Gate Blocked: ${unscored.rows[0].cnt} sheets are not yet scored against answer key v${keyVersion}.`,
    });
  }

  const sheetRows = await db.query<Record<string, unknown>>(
    `SELECT s.candidate_id, s.shift, s.image_sha256, s.raw_marks, s.wrong_count, c.date_of_birth
     FROM answer_sheets s
     LEFT JOIN candidate_info_proj c ON s.candidate_id = c.candidate_id
     WHERE s.status = 'SCORED' AND s.scored_key_version = $1`,
    [keyVersion]
  );

  const inputRows: ShiftScoreRow[] = sheetRows.rows.map((r) => ({
    candidateId: String(r.candidate_id),
    shift: Number(r.shift),
    rawMarks: Number(r.raw_marks),
    wrongCount: Number(r.wrong_count),
    dateOfBirth: String(r.date_of_birth || '1998-01-01'),
  }));

  const norm = computeNormalisation(inputRows, shiftMeanOverrides);
  const ranked = rankMeritList(norm.normalised);
  const imgMap = new Map(sheetRows.rows.map((r) => [String(r.candidate_id), String(r.image_sha256)]));

  const maxVerRes = await db.query<{ mv: number }>(`SELECT COALESCE(MAX(norm_version), 0) as mv FROM normalisation_runs`);
  const normVersion = Number(maxVerRes.rows[0]?.mv || 0) + 1;
  const nowIso = (await getVirtualNow()).toISOString();

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO normalisation_runs (norm_version, key_version, overall_mean, overall_std_dev, shift_stats_json, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [normVersion, keyVersion, norm.overallMean, norm.overallStdDev, JSON.stringify(norm.shiftStats), reason, nowIso]
    );

    for (const r of ranked) {
      await tx.query(
        `INSERT INTO normalised_scores (norm_version, candidate_id, shift, image_sha256, key_version, raw_marks, normalised_marks, wrong_count, rank_preview)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          normVersion,
          r.candidateId,
          r.shift,
          imgMap.get(r.candidateId) || '',
          keyVersion,
          r.rawMarks,
          r.normalisedMarks,
          r.wrongCount,
          r.rank,
        ]
      );
    }

    await insertOutboxEvent(tx, 'scoring-service', {
      eventType: EVENT_TYPES.NORMALISATION_COMPLETED,
      schemaVersion: 1,
      aggregateId: `NORM-V${normVersion}`,
      correlationId: req.correlationId,
      payload: {
        normVersion,
        keyVersion,
        candidateCount: ranked.length,
        overallMean: norm.overallMean,
        overallStdDev: norm.overallStdDev,
        shiftStats: norm.shiftStats,
        reason,
      },
    });
  });

  res.status(201).json({
    normVersion,
    keyVersion,
    candidateCount: ranked.length,
    overallMean: Math.round(norm.overallMean * 100) / 100,
    overallStdDev: Math.round(norm.overallStdDev * 100) / 100,
    shiftStats: norm.shiftStats,
    topPreview: ranked.slice(0, 10),
  });
});

// Publish Result Revision (Scenario 12 atomic publishAt gate & Scenario 14 numbered revision!)
app.post('/results/publish', authMiddleware(true), requireRoles('ADMIN'), async (req, res) => {
  const { normVersion, publishAt, reason = 'Initial final result publication', totalVacancies = 10 } = req.body as {
    normVersion: number;
    publishAt: string;
    reason?: string;
    totalVacancies?: number;
  };

  const normRunRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM normalisation_runs WHERE norm_version = $1`,
    [normVersion]
  );
  if (normRunRes.rowCount === 0) return res.status(404).json({ error: 'Normalisation version not found' });
  const keyVersion = Number(normRunRes.rows[0].key_version);

  // Double-check Invariant 6 before publishing!
  const pendingReview = await db.query<{ cnt: number }>(
    `SELECT COUNT(*) as cnt FROM answer_sheets WHERE status = 'NEEDS_REVIEW'`
  );
  if (Number(pendingReview.rows[0]?.cnt || 0) > 0) {
    return res.status(409).json({ error: 'Invariant 6: Cannot publish with pending human review sheets' });
  }

  const scores = await db.query<Record<string, unknown>>(
    `SELECT n.*, c.full_name, c.date_of_birth, c.phone
     FROM normalised_scores n
     LEFT JOIN candidate_info_proj c ON n.candidate_id = c.candidate_id
     WHERE n.norm_version = $1
     ORDER BY n.rank_preview ASC`,
    [normVersion]
  );

  // Build provisional vs final mark-change explanation for every candidate (Scenario 10!)
  const v1History = await db.query<{ candidate_id: string; raw_marks: number; breakdown_json: string }>(
    `SELECT candidate_id, raw_marks, breakdown_json FROM score_history WHERE key_version = 1`
  );
  const v1Map = new Map(v1History.rows.map((r) => [r.candidate_id, r]));

  const latestHistory = await db.query<{ candidate_id: string; raw_marks: number; breakdown_json: string }>(
    `SELECT candidate_id, raw_marks, breakdown_json FROM score_history WHERE key_version = $1`,
    [keyVersion]
  );
  const latestMap = new Map(latestHistory.rows.map((r) => [r.candidate_id, r]));

  const maxRev = await db.query<{ mr: number }>(`SELECT COALESCE(MAX(revision_number), 0) as mr FROM published_revisions_meta`);
  const revisionNumber = Number(maxRev.rows[0]?.mr || 0) + 1;
  const nowIso = (await getVirtualNow()).toISOString();

  const entries = scores.rows.map((r, idx) => {
    const cid = String(r.candidate_id);
    const v1 = v1Map.get(cid);
    const cur = latestMap.get(cid);
    const changedQuestions: Array<{ qNo: number; from: string; to: string; deltaChange: number }> = [];
    if (v1 && cur && keyVersion > 1) {
      const b1 = JSON.parse(v1.breakdown_json) as Array<{ qNo: number; outcome: string; delta: number }>;
      const b2 = JSON.parse(cur.breakdown_json) as Array<{ qNo: number; outcome: string; delta: number }>;
      const b1ByQ = new Map(b1.map((x) => [x.qNo, x]));
      for (const item of b2) {
        const prev = b1ByQ.get(item.qNo);
        if (prev && (prev.outcome !== item.outcome || prev.delta !== item.delta)) {
          changedQuestions.push({
            qNo: item.qNo,
            from: prev.outcome,
            to: item.outcome,
            deltaChange: Math.round((item.delta - prev.delta) * 100) / 100,
          });
        }
      }
    }

    const rank = idx + 1;
    // Assign selected candidates across recruiting departments deterministically (DEPT-01..DEPT-05)
    const selected = rank <= totalVacancies;
    const departmentId = selected ? `DEPT-0${((rank - 1) % 5) + 1}` : null;

    return {
      candidateId: cid,
      fullName: String(r.full_name || cid),
      dateOfBirth: String(r.date_of_birth || '1998-01-01'),
      phone: String(r.phone || ''),
      shift: Number(r.shift),
      imageSha256: String(r.image_sha256),
      keyVersion,
      normVersion,
      provisionalRawMarks: v1 ? Number(v1.raw_marks) : Number(r.raw_marks),
      rawMarks: Number(r.raw_marks),
      normalisedMarks: Number(r.normalised_marks),
      wrongCount: Number(r.wrong_count),
      rank,
      selected,
      departmentId,
      changedQuestions,
    };
  });

  const eventType = revisionNumber === 1 ? EVENT_TYPES.RESULT_PUBLISHED : EVENT_TYPES.RESULT_REVISION_PUBLISHED;

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO published_revisions_meta (revision_number, key_version, norm_version, reason, publish_at, published_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [revisionNumber, keyVersion, normVersion, reason, publishAt, nowIso]
    );
    await insertOutboxEvent(tx, 'scoring-service', {
      eventType,
      schemaVersion: 1,
      aggregateId: `REV-${revisionNumber}`,
      correlationId: req.correlationId,
      payload: {
        revisionNumber,
        keyVersion,
        normVersion,
        reason,
        publishAt,
        publishedAt: nowIso,
        totalVacancies,
        entries,
      },
    });
  });

  res.status(201).json({
    ok: true,
    revisionNumber,
    keyVersion,
    normVersion,
    publishAt,
    reason,
    candidateCount: entries.length,
    selectedCount: entries.filter((e) => e.selected).length,
  });
});

// Candidate score lineage & provisional-vs-final mark explanation (Invariant 5 & Scenario 10)
app.get('/scores/:candidateId/lineage', authMiddleware(true), async (req, res) => {
  const candidateId = String(req.params.candidateId);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    return res.status(403).json({ error: 'Forbidden (Invariant 10)' });
  }
  const sheet = await db.query<Record<string, unknown>>(
    `SELECT sheet_id, candidate_id, shift, image_sha256, status, scored_key_version, raw_marks, wrong_count
     FROM answer_sheets WHERE candidate_id = $1`,
    [candidateId]
  );
  if (sheet.rowCount === 0) return res.status(404).json({ error: 'Answer sheet not found' });

  const history = await db.query<Record<string, unknown>>(
    `SELECT key_version, raw_marks, correct_count, wrong_count, blank_count, breakdown_json, scored_at
     FROM score_history WHERE candidate_id = $1 ORDER BY key_version ASC`,
    [candidateId]
  );

  // Helpdesk gets mark change summary without raw image keys (Invariant 10)
  const canSeeSheet = canAccessCandidatePii(req.user, candidateId);
  res.json({
    candidateId,
    sheetId: canSeeSheet ? sheet.rows[0].sheet_id : 'REDACTED',
    imageSha256: sheet.rows[0].image_sha256,
    status: sheet.rows[0].status,
    scoredKeyVersion: sheet.rows[0].scored_key_version,
    rawMarks: sheet.rows[0].raw_marks,
    history: history.rows.map((h) => ({
      keyVersion: Number(h.key_version),
      rawMarks: Number(h.raw_marks),
      correctCount: Number(h.correct_count),
      wrongCount: Number(h.wrong_count),
      blankCount: Number(h.blank_count),
      scoredAt: h.scored_at,
      breakdown: JSON.parse(String(h.breakdown_json)),
    })),
  });
});

// Scoring status & Invariants 1(refunds), 4, 5 verifier endpoint
app.get('/invariants/scoring', async (_req, res) => {
  const sheetsByStatus = await db.query<{ status: string; cnt: number }>(
    `SELECT status, COUNT(*) as cnt FROM answer_sheets GROUP BY status`
  );
  const dupScores = await db.query(
    `SELECT candidate_id, key_version, COUNT(*) as cnt FROM score_history GROUP BY candidate_id, key_version HAVING COUNT(*) > 1`
  );
  const absentScored = await db.query(
    `SELECT sheet_id, candidate_id FROM answer_sheets WHERE status = 'FLAGGED_ABSENT' AND raw_marks IS NOT NULL`
  );
  const dupRefunds = await db.query(
    `SELECT objection_id, COUNT(*) as cnt FROM objection_refunds GROUP BY objection_id HAVING COUNT(*) > 1`
  );
  const overRefundedObj = await db.query(
    `SELECT objection_id, refund_count FROM objections WHERE refund_count > 1`
  );
  const upheldUnrefunded = await db.query(
    `SELECT objection_id FROM objections WHERE status = 'UPHELD' AND refund_count != 1`
  );
  const missingLineage = await db.query(
    `SELECT candidate_id FROM normalised_scores WHERE image_sha256 = '' OR key_version IS NULL OR norm_version IS NULL`
  );

  res.json({
    invariant4NoDoubleScore: dupScores.rowCount === 0,
    invariant5FullLineage: missingLineage.rowCount === 0,
    invariant1RefundsExactOnce:
      dupRefunds.rowCount === 0 && overRefundedObj.rowCount === 0 && upheldUnrefunded.rowCount === 0,
    absentNotScored: absentScored.rowCount === 0,
    sheetsByStatus: sheetsByStatus.rows,
  });
});

app.get('/sheets/summary', async (_req, res) => {
  const byStatus = await db.query<{ status: string; cnt: number }>(
    `SELECT status, COUNT(*) as cnt FROM answer_sheets GROUP BY status`
  );
  const byKeyVer = await db.query<{ scored_key_version: number; cnt: number }>(
    `SELECT scored_key_version, COUNT(*) as cnt FROM answer_sheets WHERE status = 'SCORED' GROUP BY scored_key_version`
  );
  res.json({ byStatus: byStatus.rows, byKeyVersion: byKeyVer.rows });
});

app.post('/admin/reset', async (_req, res) => {
  await db.exec(`
    DELETE FROM upload_sessions; DELETE FROM upload_chunks; DELETE FROM candidate_attendance_proj;
    DELETE FROM candidate_info_proj; DELETE FROM answer_sheets; DELETE FROM score_history;
    DELETE FROM corrupt_sheet_alerts; DELETE FROM answer_keys; DELETE FROM objections;
    DELETE FROM objection_refunds; DELETE FROM normalisation_runs; DELETE FROM normalised_scores;
    DELETE FROM published_revisions_meta; DELETE FROM outbox_events; DELETE FROM processed_events;
  `);
  res.json({ ok: true });
});

async function start() {
  await initDb();
  startOutboxRelay(db, 200);

  startEventConsumer({
    consumerGroup: 'scoring-service',
    eventTypes: [EVENT_TYPES.ALLOCATION_COMPLETED, EVENT_TYPES.ATTENDANCE_SYNCED],
    handler: async (ev) => {
      if (ev.eventType === EVENT_TYPES.ALLOCATION_COMPLETED) {
        const assignments = (ev.payload.assignments as Array<Record<string, unknown>>) || [];
        await db.transaction(async (tx) => {
          const claimed = await claimEventIdempotently(tx, ev.eventId, 'scoring-service');
          if (!claimed) return;
          for (const a of assignments) {
            await tx.query(
              `INSERT INTO candidate_info_proj (candidate_id, full_name, date_of_birth, phone, shift)
               VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT(candidate_id) DO UPDATE SET shift = excluded.shift`,
              [
                String(a.candidateId),
                String(a.fullName || a.candidateId),
                String(a.dateOfBirth || '1998-01-01'),
                String(a.phone || ''),
                Number(a.shift),
              ]
            );
          }
        });
      } else if (ev.eventType === EVENT_TYPES.ATTENDANCE_SYNCED) {
        // Scenario 15: Late / Out-of-order attendance arrives!
        // Retroactively flag any already-uploaded or already-scored sheet for an ABSENT candidate!
        const records = (ev.payload.records as Array<{ candidateId: string; shift: number; status: string }>) || [];
        await db.transaction(async (tx) => {
          const claimed = await claimEventIdempotently(tx, ev.eventId, 'scoring-service');
          if (!claimed) return;
          for (const r of records) {
            await tx.query(
              `INSERT INTO candidate_attendance_proj (candidate_id, shift, status, synced_at)
               VALUES ($1,$2,$3,$4)
               ON CONFLICT(candidate_id, shift) DO UPDATE SET status = excluded.status, synced_at = excluded.synced_at`,
              [r.candidateId, r.shift, r.status, ev.occurredAt]
            );
            if (r.status === 'ABSENT') {
              await tx.query(
                `UPDATE answer_sheets
                 SET status = 'FLAGGED_ABSENT', raw_marks = NULL, scored_key_version = NULL, updated_at = $1
                 WHERE candidate_id = $2 AND shift = $3`,
                [ev.occurredAt, r.candidateId, r.shift]
              );
            }
          }
        });
      }
    },
  });

  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(PORT, host, () => {
    console.log(`[scoring-service] listening on http://${host}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[scoring-service] fatal:', err);
  process.exit(1);
});
