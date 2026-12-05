import os from 'node:os';
import {
  leaseNextJob,
  ackJob,
  failJob,
  putObject,
  generateAdmitCardPdf,
  signQrToken,
  recordTrace,
  getVirtualNow,
} from '../../../packages/shared/src';

const ADMITCARD_SERVICE_URL = process.env.ADMITCARD_SERVICE_URL || 'http://127.0.0.1:4003';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
const WORKER_ID = process.env.WORKER_ID || `admitcard-worker-${os.hostname()}-${process.pid}`;
const LEASE_MS = Number(process.env.WORKER_LEASE_MS || 5000);
const SIMULATED_WORK_MS = Number(process.env.ADMITCARD_WORK_DELAY_MS || 15);

interface AdmitCardJobPayload {
  candidateId: string;
  version: number;
  fullName: string;
  dateOfBirth: string;
  centreCode: string;
  centreName: string;
  district: string;
  shift: number;
  seatNumber: number;
  isGroundFloor: boolean;
  scribeAssigned: boolean;
  photoHash: string;
  reason?: string;
}

async function processJob(job: { jobId: string; priority: number; correlationId: string; payload: AdmitCardJobPayload }) {
  const started = Date.now();
  const p = job.payload;
  const issuedAt = (await getVirtualNow()).toISOString();
  const cardId = `AC-${p.candidateId}-V${p.version}`;

  if (SIMULATED_WORK_MS > 0) {
    await new Promise((r) => setTimeout(r, SIMULATED_WORK_MS));
  }

  const qrToken = signQrToken({
    type: 'ADMIT_CARD',
    id: cardId,
    candidateId: p.candidateId,
    version: p.version,
    issuedAt,
  });

  const pdfBuffer = generateAdmitCardPdf({
    cardId,
    version: p.version,
    candidateId: p.candidateId,
    rollNumber: p.candidateId.replace('CAND', 'ROLL'),
    fullName: p.fullName,
    dateOfBirth: p.dateOfBirth,
    centreName: p.centreName,
    centreCode: p.centreCode,
    district: p.district,
    shift: p.shift,
    examDate: p.shift <= 2 ? '2026-12-19' : '2026-12-20',
    floorAssignment: p.isGroundFloor ? `Ground Floor, Seat #${p.seatNumber}` : `Seat #${p.seatNumber}`,
    scribeAssigned: p.scribeAssigned,
    photoHash: p.photoHash,
    qrToken,
    verifyUrl: `${PUBLIC_BASE_URL}/verify?token=${encodeURIComponent(qrToken)}`,
    issuedAt,
  });

  const pdfKey = `admit-cards/${p.candidateId}/${cardId}.pdf`;
  await putObject(pdfKey, pdfBuffer, 'application/pdf');

  const commitRes = await fetch(`${ADMITCARD_SERVICE_URL}/internal/admit-cards/commit`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': job.correlationId,
      'x-internal-service': 'parikshahub-internal',
    },
    body: JSON.stringify({
      cardId,
      candidateId: p.candidateId,
      version: p.version,
      centreCode: p.centreCode,
      centreName: p.centreName,
      district: p.district,
      shift: p.shift,
      seatNumber: p.seatNumber,
      photoHash: p.photoHash,
      pdfKey,
      qrToken,
      reason: p.reason || 'ISSUED',
      issuedAt,
    }),
  });

  if (!commitRes.ok) {
    throw new Error(`admitcard-service commit failed: ${commitRes.status}`);
  }

  void recordTrace({
    correlationId: job.correlationId,
    service: WORKER_ID,
    operation: `ADMIT_CARD_GENERATED:v${p.version}:P${job.priority}`,
    status: 'OK',
    durationMs: Date.now() - started,
    metadata: { candidateId: p.candidateId, cardId, priority: job.priority },
  });
}

async function runLoop() {
  console.log(`[${WORKER_ID}] started (leaseMs=${LEASE_MS})`);
  while (true) {
    try {
      const job = await leaseNextJob<AdmitCardJobPayload>('admitcard', WORKER_ID, LEASE_MS);
      if (!job) {
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }
      try {
        await processJob(job);
        await ackJob('admitcard', job.jobId);
      } catch (err) {
        console.error(`[${WORKER_ID}] job ${job.jobId} failed:`, err);
        await failJob('admitcard', job.jobId, String(err), false);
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
