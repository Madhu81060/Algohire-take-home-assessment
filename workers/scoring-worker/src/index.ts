import os from 'node:os';
import {
  leaseNextJob,
  ackJob,
  failJob,
  recordTrace,
} from '../../../packages/shared/src';

const SCORING_SERVICE_URL = process.env.SCORING_SERVICE_URL || 'http://127.0.0.1:4004';
const WORKER_ID = process.env.WORKER_ID || `scoring-worker-${os.hostname()}-${process.pid}`;
const LEASE_MS = Number(process.env.WORKER_LEASE_MS || 5000);
const SIMULATED_WORK_MS = Number(process.env.SCORING_WORK_DELAY_MS || 10);

interface ScoringJobPayload {
  sheetId: string;
  candidateId: string;
  shift: number;
  keyVersion: number;
  corrupt?: boolean;
}

async function processJob(job: { jobId: string; correlationId: string; payload: ScoringJobPayload }) {
  const started = Date.now();
  const p = job.payload;

  if (SIMULATED_WORK_MS > 0) {
    await new Promise((r) => setTimeout(r, SIMULATED_WORK_MS));
  }

  // Scenario 16: Corrupt sheet image detected -> route straight to DLQ & notify operator, NEVER block queue!
  if (p.corrupt) {
    const errMsg = `Corrupt OMR sheet image (${p.sheetId}): invalid binary header / checksum mismatch`;
    await fetch(`${SCORING_SERVICE_URL}/internal/scoring/corrupt-alert`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': job.correlationId,
        'x-internal-service': 'parikshahub-internal',
      },
      body: JSON.stringify({
        sheetId: p.sheetId,
        candidateId: p.candidateId,
        errorMessage: errMsg,
      }),
    });
    void recordTrace({
      correlationId: job.correlationId,
      service: WORKER_ID,
      operation: `SHEET_CORRUPT_DLQ:${p.sheetId}`,
      status: 'ERROR',
      durationMs: Date.now() - started,
      metadata: { sheetId: p.sheetId, error: errMsg },
    });
    await failJob('scoring', job.jobId, errMsg, true); // forceDlq = true
    return;
  }

  const res = await fetch(`${SCORING_SERVICE_URL}/internal/scoring/execute`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': job.correlationId,
      'x-internal-service': 'parikshahub-internal',
    },
    body: JSON.stringify({ sheetId: p.sheetId, keyVersion: p.keyVersion }),
  });

  if (res.status === 422) {
    const data = (await res.json()) as { error?: string };
    const errMsg = data.error || 'Corrupt sheet payload';
    await fetch(`${SCORING_SERVICE_URL}/internal/scoring/corrupt-alert`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': job.correlationId,
        'x-internal-service': 'parikshahub-internal',
      },
      body: JSON.stringify({ sheetId: p.sheetId, candidateId: p.candidateId, errorMessage: errMsg }),
    });
    await failJob('scoring', job.jobId, errMsg, true);
    return;
  }

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`scoring-service execute failed (${res.status}): ${txt}`);
  }

  await ackJob('scoring', job.jobId);
  void recordTrace({
    correlationId: job.correlationId,
    service: WORKER_ID,
    operation: `SHEET_SCORED:${p.sheetId}:k${p.keyVersion}`,
    status: 'OK',
    durationMs: Date.now() - started,
    metadata: { candidateId: p.candidateId, shift: p.shift, keyVersion: p.keyVersion },
  });
}

async function runLoop() {
  console.log(`[${WORKER_ID}] started (leaseMs=${LEASE_MS})`);
  while (true) {
    try {
      const job = await leaseNextJob<ScoringJobPayload>('scoring', WORKER_ID, LEASE_MS);
      if (!job) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      try {
        await processJob(job);
      } catch (err) {
        console.error(`[${WORKER_ID}] job ${job.jobId} failed:`, err);
        await failJob('scoring', job.jobId, String(err), false);
      }
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

runLoop().catch((err) => {
  console.error(`[${WORKER_ID}] fatal:`, err);
  process.exit(1);
});
