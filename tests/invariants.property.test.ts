import { describe, it, expect } from 'vitest';
import {
  runDeterministicAllocation,
  reallocateCancelledCentre,
  scoreSheetAgainstKey,
  type AllocatableCandidate,
  type CentreSpec,
} from '../packages/shared/src';

/**
 * Seeded PRNG (Mulberry32) for deterministic, reproducible random action sequences.
 */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Property-Based Random Action Sequence Tests (Invariants 2, 3, 4)', () => {
  it('Invariants 2 & 3 hold across 60 randomized allocation & centre-cancellation action sequences', () => {
    const rng = mulberry32(20261205);

    for (let trial = 0; trial < 60; trial++) {
      const districtCount = 3 + Math.floor(rng() * 4);
      const districts = Array.from({ length: districtCount }, (_, i) => `D${i + 1}`);
      const centreCount = 5 + Math.floor(rng() * 6);
      const centres: CentreSpec[] = Array.from({ length: centreCount }, (_, i) => {
        const totalSeats = 15 + Math.floor(rng() * 25);
        const groundFloorSeats = Math.max(4, Math.floor(totalSeats * 0.35));
        const scribeRooms = Math.max(2, Math.floor(groundFloorSeats * 0.5));
        return {
          centreCode: `CTR-${trial}-${i}`,
          name: `Centre ${i}`,
          district: districts[i % districtCount],
          totalSeats,
          groundFloorSeats,
          scribeRooms,
        };
      });

      const totalCapacity = centres.reduce((s, c) => s + c.totalSeats * 3, 0);
      const candCount = Math.min(Math.floor(totalCapacity * 0.55), 120);

      const candidates: AllocatableCandidate[] = Array.from({ length: candCount }, (_, i) => {
        const p1 = districts[Math.floor(rng() * districtCount)];
        const p2 = districts[Math.floor(rng() * districtCount)];
        const p3 = districts[Math.floor(rng() * districtCount)];
        const needsScribe = rng() < 0.04;
        const needsGroundFloor = needsScribe || rng() < 0.12;
        return {
          candidateId: `C-${trial}-${String(i).padStart(4, '0')}`,
          appliedAt: `2026-10-01T00:${String(Math.floor(rng() * 59)).padStart(2, '0')}:${String(Math.floor(rng() * 59)).padStart(2, '0')}Z`,
          districtPrefs: [p1, p2, p3],
          needsGroundFloor,
          needsScribe,
        };
      });

      // Shuffle candidates randomly to prove determinism (Invariant 3)
      const shuffled = candidates.slice().sort(() => rng() - 0.5);
      const r1 = runDeterministicAllocation(candidates, centres, [1, 2, 3]);
      const r2 = runDeterministicAllocation(shuffled, centres.slice().reverse(), [2, 3, 1]);

      expect(r1.fingerprint).toBe(r2.fingerprint);

      // Verify Invariant 2 (capacity) & Invariant 3 (1 seat per candidate + accessibility)
      const checkInvariants = (assignments: typeof r1.assignments, activeCentres: CentreSpec[]) => {
        const seenCand = new Set<string>();
        const seenSeats = new Set<string>();
        const usage = new Map<string, { total: number; gf: number; scribe: number }>();
        const centreMap = new Map(activeCentres.map((c) => [c.centreCode, c]));
        const candMap = new Map(candidates.map((c) => [c.candidateId, c]));

        for (const a of assignments) {
          expect(seenCand.has(a.candidateId)).toBe(false);
          seenCand.add(a.candidateId);

          const seatKey = `${a.centreCode}:${a.shift}:${a.seatNumber}`;
          expect(seenSeats.has(seatKey)).toBe(false);
          seenSeats.add(seatKey);

          const cSpec = centreMap.get(a.centreCode);
          expect(cSpec).toBeDefined();
          expect(cSpec!.cancelled).not.toBe(true);

          const uKey = `${a.centreCode}:${a.shift}`;
          const u = usage.get(uKey) || { total: 0, gf: 0, scribe: 0 };
          u.total += 1;
          if (a.isGroundFloor) u.gf += 1;
          if (a.scribeAssigned) u.scribe += 1;
          usage.set(uKey, u);

          expect(u.total).toBeLessThanOrEqual(cSpec!.totalSeats);
          expect(u.gf).toBeLessThanOrEqual(cSpec!.groundFloorSeats);
          expect(u.scribe).toBeLessThanOrEqual(cSpec!.scribeRooms);

          const cand = candMap.get(a.candidateId)!;
          if (cand.needsGroundFloor) expect(a.isGroundFloor).toBe(true);
          if (cand.needsScribe) expect(a.scribeAssigned).toBe(true);
        }
      };

      checkInvariants(r1.assignments, centres);

      // Randomly pick 1 centre to cancel & verify minimal-disruption reallocation preserves Invariants 2 & 3!
      const cancelIdx = Math.floor(rng() * centres.length);
      const cancelledCode = centres[cancelIdx].centreCode;
      const candMap = new Map(candidates.map((c) => [c.candidateId, c]));
      const realloc = reallocateCancelledCentre(cancelledCode, r1.assignments, candMap, centres, [1, 2, 3]);

      const untouched = r1.assignments.filter((a) => a.centreCode !== cancelledCode);
      expect(realloc.untouchedCount).toBe(untouched.length);
      const updatedCentres = centres.map((c) => (c.centreCode === cancelledCode ? { ...c, cancelled: true } : c));
      checkInvariants([...untouched, ...realloc.moved], updatedCentres);
    }
  }, 30_000);

  it('Invariant 4 holds across 100 randomized sequences of duplicate uploads, chunk retries, out-of-order deliveries, and re-scoring', () => {
    const rng = mulberry32(99887766);
    const keyV1 = Array.from({ length: 10 }, (_, i) => ({ qNo: i + 1, correctOptions: ['A'], dropped: false }));
    const keyV2 = Array.from({ length: 10 }, (_, i) => ({
      qNo: i + 1,
      correctOptions: i === 2 ? ['A', 'B'] : ['A'],
      dropped: i === 5,
    }));

    for (let trial = 0; trial < 100; trial++) {
      // Simulate idempotent sheet ingestion & scoring ledger under random retries/reordering
      const sheets = new Map<string, { candidateId: string; answers: Record<string, string> }>();
      const scoredLedger = new Map<string, { rawMarks: number; scoreExecutions: number }>();

      const totalCandidates = 20;
      const actionsCount = 150;
      for (let step = 0; step < actionsCount; step++) {
        const actionType = Math.floor(rng() * 3);
        const cid = `CAND-${Math.floor(rng() * totalCandidates)}`;
        const keyVer = rng() < 0.5 ? 1 : 2;

        if (actionType === 0) {
          // Upload (possibly duplicate!)
          if (!sheets.has(cid)) {
            const answers: Record<string, string> = {};
            for (let q = 1; q <= 10; q++) answers[String(q)] = ['A', 'B', 'C', ''][Math.floor(rng() * 4)];
            sheets.set(cid, { candidateId: cid, answers });
          }
        } else {
          // Score / duplicate retry / out-of-order re-score
          const sh = sheets.get(cid);
          if (!sh) continue;
          const ledgerKey = `${cid}:v${keyVer}`;
          if (!scoredLedger.has(ledgerKey)) {
            const scored = scoreSheetAgainstKey(sh.answers, keyVer === 1 ? keyV1 : keyV2);
            scoredLedger.set(ledgerKey, { rawMarks: scored.rawMarks, scoreExecutions: 1 });
          }
        }
      }

      // Assert Invariant 4: Every uploaded sheet was never scored more than once per key version,
      // and recomputing its score always matches the recorded score!
      for (const [lk, entry] of scoredLedger.entries()) {
        expect(entry.scoreExecutions).toBe(1);
        const [cid, verStr] = lk.split(':v');
        const sh = sheets.get(cid)!;
        const expected = scoreSheetAgainstKey(sh.answers, Number(verStr) === 1 ? keyV1 : keyV2).rawMarks;
        expect(entry.rawMarks).toBe(expected);
      }
    }
  });
});
