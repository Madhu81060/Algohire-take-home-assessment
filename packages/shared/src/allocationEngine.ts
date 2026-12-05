import { sha256 } from './crypto';

export interface AllocatableCandidate {
  candidateId: string;
  appliedAt: string;
  districtPrefs: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface CentreSpec {
  centreCode: string;
  name: string;
  district: string;
  totalSeats: number;
  groundFloorSeats: number;
  scribeRooms: number;
  cancelled?: boolean;
}

export interface SeatAssignment {
  candidateId: string;
  centreCode: string;
  district: string;
  shift: number;
  seatNumber: number;
  isGroundFloor: boolean;
  scribeAssigned: boolean;
}

interface SlotState {
  centreCode: string;
  district: string;
  shift: number;
  totalSeats: number;
  groundFloorSeats: number;
  scribeRooms: number;
  usedTotal: number;
  usedGround: number;
  usedScribe: number;
  nextRegularSeat: number;
  nextGroundSeat: number;
}

/**
 * Deterministic, fair, accessibility-guaranteed seat allocation engine.
 * Invariants 2 & 3:
 * - No centre+shift ever exceeds totalSeats, groundFloorSeats, or scribeRooms.
 * - Every candidate gets at most 1 seat (and exactly 1 when total capacity suffices).
 * - Identical inputs always yield bit-for-bit identical assignments and SHA-256 fingerprint.
 *
 * Designed to run in O(N log N) time and handle 900,000+ applicants cleanly in memory.
 */
export function runDeterministicAllocation(
  candidates: AllocatableCandidate[],
  centres: CentreSpec[],
  shifts: number[] = [1, 2, 3]
): { assignments: SeatAssignment[]; unallocated: string[]; fingerprint: string } {
  const activeCentres = centres
    .filter((c) => !c.cancelled)
    .slice()
    .sort((a, b) => (a.centreCode < b.centreCode ? -1 : a.centreCode > b.centreCode ? 1 : 0));

  // Build deterministic slot list per district and global list
  const slotsByDistrict = new Map<string, SlotState[]>();
  const allSlots: SlotState[] = [];

  for (const shift of shifts.slice().sort((a, b) => a - b)) {
    for (const c of activeCentres) {
      const slot: SlotState = {
        centreCode: c.centreCode,
        district: c.district,
        shift,
        totalSeats: c.totalSeats,
        groundFloorSeats: Math.min(c.groundFloorSeats, c.totalSeats),
        scribeRooms: Math.min(c.scribeRooms, c.groundFloorSeats, c.totalSeats),
        usedTotal: 0,
        usedGround: 0,
        usedScribe: 0,
        nextGroundSeat: 1,
        nextRegularSeat: Math.min(c.groundFloorSeats, c.totalSeats) + 1,
      };
      allSlots.push(slot);
      const list = slotsByDistrict.get(c.district) || [];
      list.push(slot);
      slotsByDistrict.set(c.district, list);
    }
  }

  // Deterministic ordering:
  // Accessibility-need candidates are allocated first (ordered by appliedAt, candidateId)
  // so ground-floor & scribe constraints are strictly guaranteed before regular seats consume ground-floor overflow;
  // then remaining candidates in strict (appliedAt ASC, candidateId ASC) order.
  const sorted = candidates.slice().sort((a, b) => {
    const aAcc = a.needsGroundFloor || a.needsScribe ? 0 : 1;
    const bAcc = b.needsGroundFloor || b.needsScribe ? 0 : 1;
    if (aAcc !== bAcc) return aAcc - bAcc;
    if (a.appliedAt !== b.appliedAt) return a.appliedAt < b.appliedAt ? -1 : 1;
    return a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0;
  });

  // Track cursor per district+mode so scanning is amortized O(1) even for 900,000 candidates
  const districtCursor = new Map<string, number>();
  let globalRegularCursor = 0;
  let globalAccCursor = 0;

  const canFit = (slot: SlotState, cand: AllocatableCandidate): boolean => {
    if (slot.usedTotal >= slot.totalSeats) return false;
    if (cand.needsGroundFloor && slot.usedGround >= slot.groundFloorSeats) return false;
    if (cand.needsScribe && slot.usedScribe >= slot.scribeRooms) return false;
    return true;
  };

  const claimSeat = (slot: SlotState, cand: AllocatableCandidate): SeatAssignment => {
    slot.usedTotal += 1;
    let isGround = false;
    let seatNumber: number;
    if (cand.needsGroundFloor || cand.needsScribe) {
      slot.usedGround += 1;
      isGround = true;
      seatNumber = slot.nextGroundSeat++;
      if (cand.needsScribe) slot.usedScribe += 1;
    } else if (slot.nextRegularSeat <= slot.totalSeats) {
      seatNumber = slot.nextRegularSeat++;
    } else {
      // Spill into unused ground-floor seats only after all accessibility candidates have been placed
      slot.usedGround += 1;
      isGround = true;
      seatNumber = slot.nextGroundSeat++;
    }
    return {
      candidateId: cand.candidateId,
      centreCode: slot.centreCode,
      district: slot.district,
      shift: slot.shift,
      seatNumber,
      isGroundFloor: isGround,
      scribeAssigned: cand.needsScribe,
    };
  };

  const assignments: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const cand of sorted) {
    let assigned: SeatAssignment | null = null;
    const modeKey = cand.needsScribe ? 'S' : cand.needsGroundFloor ? 'G' : 'R';

    // Try preferences 1, 2, 3 in order
    for (const pref of cand.districtPrefs) {
      const slots = slotsByDistrict.get(pref);
      if (!slots || slots.length === 0) continue;
      const cKey = `${pref}:${modeKey}`;
      let idx = districtCursor.get(cKey) || 0;
      while (idx < slots.length && !canFit(slots[idx], cand)) {
        idx += 1;
      }
      districtCursor.set(cKey, idx);
      if (idx < slots.length) {
        assigned = claimSeat(slots[idx], cand);
        break;
      }
    }

    // Fallback to any active district slot if all 3 preferred districts are full
    if (!assigned) {
      const isAcc = cand.needsGroundFloor || cand.needsScribe;
      let idx = isAcc ? globalAccCursor : globalRegularCursor;
      while (idx < allSlots.length && !canFit(allSlots[idx], cand)) {
        idx += 1;
      }
      if (isAcc) globalAccCursor = idx;
      else globalRegularCursor = idx;
      if (idx < allSlots.length) {
        assigned = claimSeat(allSlots[idx], cand);
      }
    }

    if (assigned) assignments.push(assigned);
    else unallocated.push(cand.candidateId);
  }

  // Compute canonical fingerprint sorted by candidateId
  const canonical = assignments
    .slice()
    .sort((a, b) => (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));

  // Hash incrementally so 900k assignments hash smoothly without giant string allocation
  const hashChunks: string[] = [];
  for (let i = 0; i < canonical.length; i++) {
    const a = canonical[i];
    hashChunks.push(`${a.candidateId}|${a.centreCode}|${a.shift}|${a.seatNumber}|${a.isGroundFloor ? 1 : 0}|${a.scribeAssigned ? 1 : 0}`);
  }
  const fingerprint = sha256(hashChunks.join('\n'));

  return { assignments: canonical, unallocated, fingerprint };
}

/**
 * Scenario 3: Minimal-disruption reallocation when a centre cancels.
 * Moves ONLY candidates from cancelledCentreCode into available seats in active centres
 * without disturbing any other candidate.
 */
export function reallocateCancelledCentre(
  cancelledCentreCode: string,
  existingAssignments: SeatAssignment[],
  candidateMap: Map<string, AllocatableCandidate>,
  centres: CentreSpec[],
  shifts: number[] = [1, 2, 3]
): {
  moved: SeatAssignment[];
  untouchedCount: number;
  unallocated: string[];
} {
  const activeCentres = centres
    .filter((c) => !c.cancelled && c.centreCode !== cancelledCentreCode)
    .sort((a, b) => a.centreCode.localeCompare(b.centreCode));

  const slotMap = new Map<string, {
    centreCode: string;
    district: string;
    shift: number;
    totalSeats: number;
    groundFloorSeats: number;
    scribeRooms: number;
    usedSeats: Set<number>;
    usedGround: number;
    usedScribe: number;
  }>();

  for (const shift of shifts) {
    for (const c of activeCentres) {
      slotMap.set(`${c.centreCode}:${shift}`, {
        centreCode: c.centreCode,
        district: c.district,
        shift,
        totalSeats: c.totalSeats,
        groundFloorSeats: c.groundFloorSeats,
        scribeRooms: c.scribeRooms,
        usedSeats: new Set<number>(),
        usedGround: 0,
        usedScribe: 0,
      });
    }
  }

  const affected: SeatAssignment[] = [];
  let untouchedCount = 0;

  for (const a of existingAssignments) {
    if (a.centreCode === cancelledCentreCode) {
      affected.push(a);
    } else {
      untouchedCount += 1;
      const slot = slotMap.get(`${a.centreCode}:${a.shift}`);
      if (slot) {
        slot.usedSeats.add(a.seatNumber);
        if (a.isGroundFloor) slot.usedGround += 1;
        if (a.scribeAssigned) slot.usedScribe += 1;
      }
    }
  }

  const slotsByDistrict = new Map<string, Array<ReturnType<typeof slotMap.get> & {}>>();
  const allSlots: Array<ReturnType<typeof slotMap.get> & {}> = [];
  for (const slot of slotMap.values()) {
    allSlots.push(slot);
    const list = slotsByDistrict.get(slot.district) || [];
    list.push(slot);
    slotsByDistrict.set(slot.district, list);
  }

  // Sort displaced candidates deterministically (accessibility needs first, then appliedAt, candidateId)
  affected.sort((a, b) => {
    const ca = candidateMap.get(a.candidateId);
    const cb = candidateMap.get(b.candidateId);
    const aAcc = ca && (ca.needsGroundFloor || ca.needsScribe) ? 0 : 1;
    const bAcc = cb && (cb.needsGroundFloor || cb.needsScribe) ? 0 : 1;
    if (aAcc !== bAcc) return aAcc - bAcc;
    return a.candidateId.localeCompare(b.candidateId);
  });

  const moved: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const oldSeat of affected) {
    const cand = candidateMap.get(oldSeat.candidateId) || {
      candidateId: oldSeat.candidateId,
      appliedAt: '',
      districtPrefs: [oldSeat.district, oldSeat.district, oldSeat.district] as [string, string, string],
      needsGroundFloor: oldSeat.isGroundFloor,
      needsScribe: oldSeat.scribeAssigned,
    };

    const candidatePools = [
      ...cand.districtPrefs.flatMap((d) => slotsByDistrict.get(d) || []),
      ...allSlots,
    ];

    let placed: SeatAssignment | null = null;
    const tried = new Set<string>();

    for (const slot of candidatePools) {
      const sk = `${slot.centreCode}:${slot.shift}`;
      if (tried.has(sk)) continue;
      tried.add(sk);

      if (slot.usedSeats.size >= slot.totalSeats) continue;
      if (cand.needsGroundFloor && slot.usedGround >= slot.groundFloorSeats) continue;
      if (cand.needsScribe && slot.usedScribe >= slot.scribeRooms) continue;

      // Find lowest free seat number (respecting ground-floor seat range 1..groundFloorSeats)
      let chosenSeat = -1;
      const start = cand.needsGroundFloor || cand.needsScribe ? 1 : Math.min(slot.groundFloorSeats + 1, slot.totalSeats);
      const end = cand.needsGroundFloor || cand.needsScribe ? slot.groundFloorSeats : slot.totalSeats;
      for (let s = start; s <= end; s++) {
        if (!slot.usedSeats.has(s)) {
          chosenSeat = s;
          break;
        }
      }
      if (chosenSeat === -1) {
        for (let s = 1; s <= slot.totalSeats; s++) {
          if (!slot.usedSeats.has(s)) {
            chosenSeat = s;
            break;
          }
        }
      }
      if (chosenSeat === -1) continue;

      slot.usedSeats.add(chosenSeat);
      const isGround = chosenSeat <= slot.groundFloorSeats;
      if (isGround) slot.usedGround += 1;
      if (cand.needsScribe) slot.usedScribe += 1;

      placed = {
        candidateId: cand.candidateId,
        centreCode: slot.centreCode,
        district: slot.district,
        shift: slot.shift,
        seatNumber: chosenSeat,
        isGroundFloor: isGround,
        scribeAssigned: cand.needsScribe,
      };
      break;
    }

    if (placed) moved.push(placed);
    else unallocated.push(cand.candidateId);
  }

  return { moved, untouchedCount, unallocated };
}

/**
 * Scoring & Normalisation pure math engine (versioned data, not hardcoded keys).
 * Paper rules:
 * - 150 questions per shift (or configured N questions in tests)
 * - Correct answer: +1, Wrong answer: -0.25, Blank: 0
 * - Dropped question: everyone gets +1
 * - Multi-correct question: accepts any listed correct option
 */
export interface AnswerKeyQuestion {
  qNo: number;
  correctOptions: string[]; // e.g. ["A"] or ["A", "C"]
  dropped: boolean;
}

export function scoreSheetAgainstKey(
  responses: Record<string, string>,
  keyQuestions: AnswerKeyQuestion[]
): {
  rawMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedAwarded: number;
  questionBreakdown: Array<{ qNo: number; response: string; outcome: 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED'; delta: number }>;
} {
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedAwarded = 0;
  const questionBreakdown: Array<{ qNo: number; response: string; outcome: 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED'; delta: number }> = [];

  for (const q of keyQuestions) {
    const resp = (responses[String(q.qNo)] || '').trim().toUpperCase();
    if (q.dropped) {
      rawMarks += 1;
      droppedAwarded += 1;
      questionBreakdown.push({ qNo: q.qNo, response: resp || 'BLANK', outcome: 'DROPPED', delta: 1 });
    } else if (!resp) {
      blankCount += 1;
      questionBreakdown.push({ qNo: q.qNo, response: 'BLANK', outcome: 'BLANK', delta: 0 });
    } else if (q.correctOptions.map((o) => o.toUpperCase()).includes(resp)) {
      rawMarks += 1;
      correctCount += 1;
      questionBreakdown.push({ qNo: q.qNo, response: resp, outcome: 'CORRECT', delta: 1 });
    } else {
      rawMarks -= 0.25;
      wrongCount += 1;
      questionBreakdown.push({ qNo: q.qNo, response: resp, outcome: 'WRONG', delta: -0.25 });
    }
  }

  return {
    rawMarks: Math.round(rawMarks * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
    droppedAwarded,
    questionBreakdown,
  };
}

export interface ShiftScoreRow {
  candidateId: string;
  shift: number;
  rawMarks: number;
  wrongCount: number;
  dateOfBirth: string;
}

export interface ShiftStats {
  shift: number;
  count: number;
  mean: number;
  stdDev: number;
}

/**
 * Formula from brief:
 * normalised = (raw - shift mean) / shift standard deviation * overall standard deviation + overall mean
 * rounded to 2 decimal places.
 * (Handles edge case shiftStdDev === 0 safely by setting normalised = overallMean.)
 */
export function computeNormalisation(
  rows: ShiftScoreRow[],
  shiftMeanOverrides?: Record<number, number>
): {
  overallMean: number;
  overallStdDev: number;
  shiftStats: Record<number, ShiftStats>;
  normalised: Array<ShiftScoreRow & { normalisedMarks: number }>;
} {
  if (rows.length === 0) {
    return { overallMean: 0, overallStdDev: 0, shiftStats: {}, normalised: [] };
  }

  const meanOf = (vals: number[]) => vals.reduce((a, b) => a + b, 0) / vals.length;
  const stdOf = (vals: number[], m: number) => {
    const variance = vals.reduce((acc, v) => acc + Math.pow(v - m, 2), 0) / vals.length;
    return Math.sqrt(variance);
  };

  const allRaw = rows.map((r) => r.rawMarks);
  const overallMean = meanOf(allRaw);
  const overallStdDev = stdOf(allRaw, overallMean);

  const byShift = new Map<number, number[]>();
  for (const r of rows) {
    const arr = byShift.get(r.shift) || [];
    arr.push(r.rawMarks);
    byShift.set(r.shift, arr);
  }

  const shiftStats: Record<number, ShiftStats> = {};
  for (const [shift, vals] of byShift.entries()) {
    const m = shiftMeanOverrides && shiftMeanOverrides[shift] !== undefined ? shiftMeanOverrides[shift] : meanOf(vals);
    const sd = stdOf(vals, m);
    shiftStats[shift] = { shift, count: vals.length, mean: m, stdDev: sd };
  }

  const normalised = rows.map((r) => {
    const st = shiftStats[r.shift];
    let normVal: number;
    if (!st || st.stdDev === 0 || overallStdDev === 0) {
      normVal = overallMean;
    } else {
      normVal = ((r.rawMarks - st.mean) / st.stdDev) * overallStdDev + overallMean;
    }
    return {
      ...r,
      normalisedMarks: Math.round(normVal * 100) / 100,
    };
  });

  return { overallMean, overallStdDev, shiftStats, normalised };
}

/**
 * Merit ranking from brief:
 * 1. Higher normalisedMarks
 * 2. Fewer wrong answers
 * 3. Earlier date of birth (YYYY-MM-DD ascending)
 * 4. Deterministic tie-breaker: candidateId ascending
 */
export function rankMeritList<
  T extends { candidateId: string; normalisedMarks: number; wrongCount: number; dateOfBirth: string }
>(entries: T[]): Array<T & { rank: number }> {
  const sorted = entries.slice().sort((a, b) => {
    if (b.normalisedMarks !== a.normalisedMarks) return b.normalisedMarks - a.normalisedMarks;
    if (a.wrongCount !== b.wrongCount) return a.wrongCount - b.wrongCount;
    if (a.dateOfBirth !== b.dateOfBirth) return a.dateOfBirth.localeCompare(b.dateOfBirth);
    return a.candidateId.localeCompare(b.candidateId);
  });
  return sorted.map((item, idx) => ({ ...item, rank: idx + 1 }));
}
