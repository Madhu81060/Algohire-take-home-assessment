/**
 * Seeds ParikshaHub with realistic Saptagiri State Recruitment Board demo data.
 * Safe to run on startup (both local & Docker Compose).
 */
export {};
const API_URL = process.env.API_URL || 'http://127.0.0.1:4000';

async function api(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {
    'x-correlation-id': `seed-${Date.now()}`,
  };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(`${API_URL}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    return { status: res.status, data: text };
  }
}

async function waitForGateway() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.data?.services?.application === 'UP' && r.data?.services?.results === 'UP') {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Gateway not ready for seeding');
}

function makeKeyQuestions(shift: number, version: number) {
  const opts = ['A', 'B', 'C', 'D'];
  return Array.from({ length: 20 }, (_, i) => {
    const qNo = i + 1;
    let correctOptions = [opts[(qNo + shift) % 4]];
    let dropped = false;
    if (version >= 2) {
      if (qNo === 3) correctOptions = ['A', 'B']; // Multi-correct question!
      if (qNo === 7) correctOptions = [opts[(qNo + shift + 1) % 4]]; // Changed answer
      if (qNo === 12) correctOptions = [opts[(qNo + shift + 2) % 4]]; // Changed answer
      if (qNo === 15) dropped = true; // Dropped question -> everyone gets +1!
    }
    return { qNo, correctOptions, dropped };
  });
}

function makeCandidateAnswers(idx: number, shift: number) {
  const opts = ['A', 'B', 'C', 'D'];
  const answers: Record<string, string> = {};
  for (let q = 1; q <= 20; q++) {
    const correct = opts[(q + shift) % 4];
    if ((idx + q) % 9 === 0) {
      answers[String(q)] = ''; // Blank
    } else if ((idx * 3 + q) % 5 === 0) {
      answers[String(q)] = opts[(q + shift + 1) % 4]; // Wrong in v1, some become right in v2!
    } else {
      answers[String(q)] = correct;
    }
  }
  return answers;
}

async function main() {
  console.log(`[seed] Waiting for ParikshaHub API Gateway at ${API_URL}...`);
  await waitForGateway();

  // Set deterministic virtual clock
  await api('/api/clock/set', { method: 'POST', body: { now: '2026-12-05T10:00:00.000Z' } });

  const adminLogin = await api('/api/auth/login', { method: 'POST', body: { demoKey: 'admin' } });
  const adminToken = adminLogin.data.token as string;
  const expertLogin = await api('/api/auth/login', { method: 'POST', body: { demoKey: 'expert' } });
  const expertToken = expertLogin.data.token as string;
  const reviewerLogin = await api('/api/auth/login', { method: 'POST', body: { demoKey: 'reviewer' } });
  const reviewerToken = reviewerLogin.data.token as string;

  // Check if already seeded
  const existingApps = await api('/api/applications', { token: adminToken });
  if (existingApps.data?.total >= 20) {
    console.log(`[seed] Already seeded (${existingApps.data.total} applications). Skipping.`);
    return;
  }

  console.log('[seed] 1. Creating 6 Saptagiri State exam centres across 4 districts...');
  await api('/api/centres', {
    method: 'POST',
    token: adminToken,
    body: {
      centres: [
        { centreCode: 'CTR-D01-A', name: 'Saptagiri Govt. Engineering College', district: 'D01', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
        { centreCode: 'CTR-D01-B', name: 'Central Polytechnic Hall, North', district: 'D01', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
        { centreCode: 'CTR-D02-A', name: 'Vijayanagar State University Block II', district: 'D02', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
        { centreCode: 'CTR-D02-B', name: 'East Zone Model High School', district: 'D02', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
        { centreCode: 'CTR-D03-A', name: 'Coastal Institute of Public Admin', district: 'D03', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
        { centreCode: 'CTR-D04-A', name: 'Deccan Science Academy, South', district: 'D04', totalSeats: 25, groundFloorSeats: 8, scribeRooms: 4 },
      ],
    },
  });

  console.log('[seed] 2. Registering 30 demo candidates & processing fee payments/waivers...');
  const names = [
    'Aarav Sharma', 'Priya Nair', 'Rohan Kulkarni', 'Divya Menon', 'Karthik Rao',
    'Sneha Deshmukh', 'Vikram Patel', 'Anjali Verma', 'Siddharth Joshi', 'Megha Pillai',
    'Arjun Reddy', 'Kavya Subramanian', 'Nikhil Gupta', 'Pooja Banerjee', 'Rahul Chatterjee',
    'Neha Choudhary', 'Pranav Mishra', 'Swati Agarwal', 'Manish Tiwari', 'Ritika Kapoor',
    'Deepak Yadav', 'Shreya Sengupta', 'Varun Malhotra', 'Aditi Hegde', 'Gaurav Bhatia',
    'Tanvi Gokhale', 'Abhishek Sinha', 'Nandini Krishnan', 'Kunal Mehta', 'Ishita Roy',
  ];
  const districts = ['D01', 'D02', 'D03', 'D04'];

  for (let i = 0; i < 30; i++) {
    const cid = `CAND-2026-${String(i + 1).padStart(5, '0')}`;
    const d1 = districts[i % districts.length];
    const d2 = districts[(i + 1) % districts.length];
    const d3 = districts[(i + 2) % districts.length];
    const feeWaived = i === 1 || i % 7 === 0;
    const needsGroundFloor = i === 0 || i % 6 === 0;
    const needsScribe = i === 0 || i === 12;

    await api('/api/applications', {
      method: 'POST',
      body: {
        candidateId: cid,
        fullName: names[i],
        dateOfBirth: `199${5 + (i % 5)}-0${1 + (i % 9)}-${String(10 + (i % 18)).padStart(2, '0')}`,
        email: `candidate${i + 1}@demo.parikshahub.gov.in`,
        phone: `+91980000${String(1000 + i)}`,
        districtPrefs: [d1, d2, d3],
        needsGroundFloor,
        needsScribe,
        feeWaived,
        appliedAt: new Date(Date.UTC(2026, 10, 1, 9, i, 0)).toISOString(),
      },
    });

    if (!feeWaived) {
      await api(`/api/applications/${cid}/pay`, {
        method: 'POST',
        token: adminToken,
        body: { idempotencyKey: `seed-fee-${cid}` },
      });
    }
  }

  // Wait briefly for outbox relay -> allocation-service eligible_candidates projection
  await new Promise((r) => setTimeout(r, 1400));

  console.log('[seed] 3. Running deterministic seat allocation...');
  const alloc = await api('/api/allocations/run', { method: 'POST', token: adminToken });
  console.log(`[seed] Allocated ${alloc.data.allocatedCount} candidates (fingerprint: ${String(alloc.data.fingerprint || '').slice(0, 16)}...)`);

  await new Promise((r) => setTimeout(r, 1000));

  console.log('[seed] 4. Generating Admit Cards via background worker queue...');
  await api('/api/admit-cards/generate-bulk', { method: 'POST', token: adminToken });
  await new Promise((r) => setTimeout(r, 1800));

  console.log('[seed] 5. Publishing Provisional Answer Keys (v1) for Shifts 1, 2, 3...');
  for (const shift of [1, 2, 3]) {
    await api('/api/answer-keys', {
      method: 'POST',
      token: expertToken,
      body: { shift, version: 1, status: 'PROVISIONAL', questions: makeKeyQuestions(shift, 1), reason: 'Provisional Answer Key' },
    });
  }

  console.log('[seed] 6. Uploading OMR answer sheets via resumable hub chunks (including 1 unreadable sheet & 1 corrupt sheet)...');
  const allocList = await api('/api/allocations?limit=100', { token: adminToken });
  const allocRows = (allocList.data.allocations || []) as Array<{ candidate_id: string; shift: number }>;

  const chunk1 = allocRows.slice(0, 15).map((r, idx) => ({
    candidateId: r.candidate_id,
    shift: Number(r.shift),
    answers: makeCandidateAnswers(idx, Number(r.shift)),
  }));
  const chunk2 = allocRows.slice(15).map((r, idx) => {
    const absIdx = idx + 15;
    if (absIdx === 28) {
      // Unreadable sheet -> goes to Human Review Queue (Scenario 8)
      return {
        candidateId: r.candidate_id,
        shift: Number(r.shift),
        unreadable: true,
        unreadableReason: 'Smudged OMR bubbles on Q4-Q9 (requires human verification)',
      };
    }
    if (absIdx === 29) {
      // Corrupt sheet image -> goes to DLQ + operator alert without blocking! (Scenario 16)
      return {
        candidateId: r.candidate_id,
        shift: Number(r.shift),
        corrupt: true,
      };
    }
    return {
      candidateId: r.candidate_id,
      shift: Number(r.shift),
      answers: makeCandidateAnswers(absIdx, Number(r.shift)),
    };
  });

  const sess = await api('/api/scans/sessions', {
    method: 'POST',
    token: reviewerToken,
    body: { hubId: 'HUB-D01', batchHash: 'SEED-BATCH-001', totalChunks: 2 },
  });
  await api(`/api/scans/sessions/${sess.data.sessionId}/chunks/0`, { method: 'PUT', token: reviewerToken, body: { sheets: chunk1 } });
  await api(`/api/scans/sessions/${sess.data.sessionId}/chunks/1`, { method: 'PUT', token: reviewerToken, body: { sheets: chunk2 } });
  await api(`/api/scans/sessions/${sess.data.sessionId}/complete`, { method: 'POST', token: reviewerToken });

  await new Promise((r) => setTimeout(r, 1500));

  console.log('[seed] 7. Filing sample objections & upholding Q3 & Q15 (exact-once ₹100 refund)...');
  const firstShift = Number(allocRows[0]?.shift || 1);
  await api('/api/objections', {
    method: 'POST',
    token: adminToken,
    body: { candidateId: 'CAND-2026-00001', shift: firstShift, qNo: 3, claimedOption: 'B', rationale: 'Both A and B satisfy the statutory definition.' },
  });
  await api('/api/objections', {
    method: 'POST',
    token: adminToken,
    body: { candidateId: 'CAND-2026-00002', shift: firstShift, qNo: 15, claimedOption: 'C', rationale: 'Question has typographical error in unit conversion.' },
  });
  await api('/api/objections/adjudicate-question', {
    method: 'POST',
    token: expertToken,
    body: { shift: firstShift, qNo: 3, decision: 'UPHELD' },
  });
  await api('/api/objections/adjudicate-question', {
    method: 'POST',
    token: expertToken,
    body: { shift: firstShift, qNo: 15, decision: 'UPHELD' },
  });

  console.log('[seed] 8. Resolving the 1 human-review sheet so Invariant 6 publication gate passes...');
  const rq = await api('/api/review-queue', { token: reviewerToken });
  for (const item of rq.data.reviewQueue || []) {
    await api(`/api/review-queue/${item.sheet_id}/resolve`, {
      method: 'POST',
      token: reviewerToken,
      body: { answers: makeCandidateAnswers(28, Number(item.shift)) },
    });
  }

  console.log('[seed] 9. Publishing Revised Final Answer Keys (v2: 3 changes + 1 dropped Q15) & re-scoring...');
  for (const shift of [1, 2, 3]) {
    await api('/api/answer-keys', {
      method: 'POST',
      token: expertToken,
      body: {
        shift,
        version: 2,
        status: 'FINAL',
        questions: makeKeyQuestions(shift, 2),
        reason: 'Final Revised Key after expert review of objections (Q3 multi-correct, Q7/Q12 updated, Q15 dropped)',
      },
    });
  }

  await new Promise((r) => setTimeout(r, 2000));

  console.log('[seed] 10. Running shift normalisation (v1) & publishing Revision 1 results...');
  const norm = await api('/api/normalisation/run', {
    method: 'POST',
    token: adminToken,
    body: { keyVersion: 2, reason: 'Final Key v2 Equipercentile/Z-Score Shift Normalisation' },
  });
  await api('/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: {
      normVersion: norm.data.normVersion,
      publishAt: '2026-12-05T10:00:00.000Z',
      reason: 'Official Final Result Publication (Revision 1)',
      totalVacancies: 10,
    },
  });

  await new Promise((r) => setTimeout(r, 1500));
  console.log('[seed] Seeding complete! Demo logins ready for all 6 roles.');
}

main().catch((err) => {
  console.error('[seed] error:', err);
  process.exit(1);
});
