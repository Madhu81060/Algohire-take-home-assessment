'use client';

import { useEffect, useState } from 'react';
import {
  Clock,
  Building2,
  ShieldCheck,
  AlertOctagon,
  RefreshCw,
  Play,
  Trash2,
  RotateCcw,
  Activity,
  GitBranch,
  Layers,
} from 'lucide-react';
import { apiFetch, type AuthSession } from '@/lib/api';

interface Props {
  session: AuthSession;
  onToast: (msg: string) => void;
  onClockChanged: () => void;
}

export function AdminConsole({ session, onToast, onClockChanged }: Props) {
  const [centres, setCentres] = useState<Array<Record<string, unknown>>>([]);
  const [shiftUsage, setShiftUsage] = useState<Array<Record<string, unknown>>>([]);
  const [invariants, setInvariants] = useState<Record<string, unknown> | null>(null);
  const [queueStats, setQueueStats] = useState<Record<string, unknown>>({});
  const [meritData, setMeritData] = useState<Record<string, unknown> | null>(null);
  const [traces, setTraces] = useState<Array<Record<string, unknown>>>([]);
  const [selectedTrace, setSelectedTrace] = useState<{ correlationId: string; spans: Array<Record<string, unknown>> } | null>(null);
  const [rebuildProof, setRebuildProof] = useState<{ before?: string; after?: string; match?: boolean } | null>(null);
  const [publishReason, setPublishReason] = useState('Corrected Shift 2 Normalisation Mean Audit Fix');
  const [busy, setBusy] = useState(false);

  const loadAll = async () => {
    const [c, inv, q, m, t] = await Promise.all([
      apiFetch<{ centres: Array<Record<string, unknown>>; shiftUsage: Array<Record<string, unknown>> }>('/api/centres'),
      apiFetch<Record<string, unknown>>('/api/invariants/all'),
      apiFetch<Record<string, unknown>>('/api/queues/stats'),
      apiFetch<Record<string, unknown>>('/api/merit-list?limit=15', { token: session.token }),
      apiFetch<{ traces: Array<Record<string, unknown>> }>('/api/traces'),
    ]);
    if (c.ok) {
      setCentres(c.data.centres || []);
      setShiftUsage(c.data.shiftUsage || []);
    }
    if (inv.ok) setInvariants(inv.data);
    if (q.ok) setQueueStats(q.data);
    if (m.ok) setMeritData(m.data);
    if (t.ok) setTraces(t.data.traces || []);
  };

  useEffect(() => {
    void loadAll();
  }, [session.token]);

  const advanceClock = async (ms: number, label: string) => {
    await apiFetch('/api/clock/advance', { method: 'POST', body: { ms } });
    onToast(`Virtual clock advanced by ${label}`);
    onClockChanged();
    await loadAll();
  };

  const runAllocation = async () => {
    setBusy(true);
    const res = await apiFetch<{ allocatedCount: number; fingerprint: string }>('/api/allocations/run', {
      method: 'POST',
      token: session.token,
    });
    if (res.ok) {
      onToast(`Deterministic allocation completed: ${res.data.allocatedCount} seats (SHA-256: ${res.data.fingerprint.slice(0, 12)}…)`);
    }
    await loadAll();
    setBusy(false);
  };

  const cancelCentre = async (centreCode: string) => {
    setBusy(true);
    const res = await apiFetch<{ movedCount: number; untouchedCount: number }>(`/api/centres/${centreCode}/cancel`, {
      method: 'POST',
      token: session.token,
      body: { reason: 'District collector flood warning 3 days before exam' },
    });
    if (res.ok) {
      onToast(
        `Centre ${centreCode} cancelled! Moved ${res.data.movedCount} candidates; ${res.data.untouchedCount} other candidates untouched. Priority admit card reissues & SMS queued.`
      );
    }
    await loadAll();
    setBusy(false);
  };

  const triggerBulkAdmitCards = async () => {
    setBusy(true);
    const res = await apiFetch<{ enqueued: number }>('/api/admit-cards/generate-bulk', {
      method: 'POST',
      token: session.token,
    });
    onToast(res.ok ? `Bulk admit card run enqueued (${res.data.enqueued} jobs).` : 'Failed to trigger bulk run');
    setTimeout(() => void loadAll(), 900);
    setBusy(false);
  };

  const publishCorrectedRevision = async () => {
    setBusy(true);
    const normRes = await apiFetch<{ normVersion: number }>('/api/normalisation/run', {
      method: 'POST',
      token: session.token,
      body: { keyVersion: 2, reason: publishReason },
    });
    if (!normRes.ok) {
      onToast(`Normalisation blocked: ${JSON.stringify(normRes.data)}`);
      setBusy(false);
      return;
    }
    const clock = await apiFetch<{ now: string }>('/api/clock');
    const pubRes = await apiFetch<{ revisionNumber: number }>('/api/results/publish', {
      method: 'POST',
      token: session.token,
      body: {
        normVersion: normRes.data.normVersion,
        publishAt: clock.data.now,
        reason: publishReason,
        totalVacancies: 10,
      },
    });
    if (pubRes.ok) {
      onToast(`Published numbered Revision #${pubRes.data.revisionNumber}! Affected departments notified via signed webhooks.`);
    }
    setTimeout(() => void loadAll(), 900);
    setBusy(false);
  };

  const runMeritRebuildProof = async () => {
    setBusy(true);
    const del = await apiFetch<{ previousMeritHash: string }>('/api/admin/merit-list', {
      method: 'DELETE',
      token: session.token,
    });
    const reb = await apiFetch<{ rebuiltMeritHash: string; replayedEvents: number }>('/api/admin/merit-list/rebuild', {
      method: 'POST',
      token: session.token,
    });
    const before = del.data.previousMeritHash;
    const after = reb.data.rebuiltMeritHash;
    setRebuildProof({ before, after, match: Boolean(before && before === after) });
    onToast(
      before === after
        ? `Scenario 18 Verified! Merit list deleted and rebuilt from ${reb.data.replayedEvents} events with IDENTICAL SHA-256 hash.`
        : 'Merit list rebuilt from event history.'
    );
    await loadAll();
    setBusy(false);
  };

  const inspectTrace = async (corrId: string) => {
    const res = await apiFetch<{ correlationId: string; spans: Array<Record<string, unknown>> }>(
      `/api/traces/${encodeURIComponent(corrId)}`
    );
    if (res.ok) setSelectedTrace(res.data);
  };

  const invPay = (invariants?.payments || {}) as Record<string, unknown>;
  const invAlloc = (invariants?.allocation || {}) as Record<string, unknown>;
  const invScore = (invariants?.scoring || {}) as Record<string, unknown>;
  const invNotif = (invariants?.notifications || {}) as Record<string, unknown>;

  const invariantCards = [
    { label: 'Inv 1: Exact-Once Fee & Refund', ok: Boolean(invPay.invariant1Holds && invScore.invariant1RefundsExactOnce) },
    { label: 'Inv 2: Zero Centre Overfill', ok: Boolean(invAlloc.invariant2Holds) },
    { label: 'Inv 3: Accessibility & Determinism', ok: Boolean(invAlloc.invariant3AccessibilityHolds) },
    { label: 'Inv 4: Zero Double-Scoring', ok: Boolean(invScore.invariant4NoDoubleScore) },
    { label: 'Inv 5: Full Mark Lineage', ok: Boolean(invScore.invariant5FullLineage) },
    { label: 'Inv 9: Exact-Once Per Channel', ok: Boolean(invNotif.invariant9NoDuplicatePerChannel) },
  ];

  const meritEntries = (meritData?.entries || []) as Array<Record<string, unknown>>;
  const meritRev = (meritData?.revision || null) as Record<string, unknown> | null;

  return (
    <div className="space-y-6">
      {/* Live Invariants Banner */}
      <div className="card-white p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[#1D4ED8]" /> Live System Invariants Monitor
          </h2>
          <button onClick={() => void loadAll()} className="btn-outline-blue text-xs flex items-center gap-1">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh Telemetry
          </button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {invariantCards.map((ic) => (
            <div
              key={ic.label}
              className={`rounded-xl p-3 border text-xs font-semibold ${
                ic.ok ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'
              }`}
            >
              <div className="flex items-center gap-1.5 mb-1">
                <span className={`w-2 h-2 rounded-full ${ic.ok ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                <span>{ic.ok ? 'HOLDING' : 'CHECK'}</span>
              </div>
              <div className="text-[11px] leading-snug">{ic.label}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Controls: Virtual Clock + Core Operations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-white p-6 space-y-4">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Clock className="w-5 h-5 text-[#1D4ED8]" /> Virtual Clock & Orchestration Controls
          </h3>
          <p className="text-xs text-slate-600">
            Advance virtual time to test exact-minute result publication gates and deadlines without wall-clock waiting.
          </p>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => advanceClock(60_000, '+1 minute')} className="btn-outline-blue text-xs">
              +1 Minute
            </button>
            <button onClick={() => advanceClock(3_600_000, '+1 hour')} className="btn-outline-blue text-xs">
              +1 Hour
            </button>
            <button onClick={() => advanceClock(86_400_000, '+1 day')} className="btn-outline-blue text-xs">
              +24 Hours
            </button>
          </div>

          <div className="pt-3 border-t border-blue-100 flex flex-wrap gap-2">
            <button onClick={runAllocation} disabled={busy} className="btn-blue text-xs flex items-center gap-1.5">
              <Play className="w-3.5 h-3.5" /> Re-Run Deterministic Allocation
            </button>
            <button onClick={triggerBulkAdmitCards} disabled={busy} className="btn-outline-blue text-xs flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" /> Enqueue Bulk Admit Cards
            </button>
          </div>

          <div className="pt-3 border-t border-blue-100 space-y-2">
            <label className="text-xs font-semibold text-slate-600 block">Publish Numbered Result Revision (Invariant 7)</label>
            <div className="flex gap-2">
              <input
                value={publishReason}
                onChange={(e) => setPublishReason(e.target.value)}
                className="flex-1 rounded-lg border border-blue-200 px-3 py-1.5 text-xs"
              />
              <button onClick={publishCorrectedRevision} disabled={busy} className="btn-blue text-xs">
                Publish Revision
              </button>
            </div>
          </div>
        </div>

        {/* Queue Depth & Scenario 18 Merit Rebuild */}
        <div className="card-white p-6 space-y-4">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Activity className="w-5 h-5 text-[#1D4ED8]" /> Worker Queues & History Rebuild (Scenario 18)
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            {['admitcard', 'scoring', 'notifications', 'webhooks'].map((q) => {
              const st = (queueStats[q] || {}) as Record<string, number>;
              return (
                <div key={q} className="p-3 rounded-xl bg-blue-50/60 border border-blue-100">
                  <div className="font-bold text-[#0F4C81] uppercase">{q}</div>
                  <div className="mt-1 text-slate-600">Pending: {st.PENDING ?? st.pending ?? 0}</div>
                  <div className="text-emerald-700">Done: {st.COMPLETED ?? 0}</div>
                  <div className="text-red-600 font-semibold">DLQ: {st.DLQ ?? st.dlq ?? 0}</div>
                </div>
              );
            })}
          </div>

          <div className="pt-3 border-t border-blue-100 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#0F4C81]">Scenario 18: Delete & Rebuild Merit List</span>
              <button
                onClick={runMeritRebuildProof}
                disabled={busy}
                className="btn-outline-blue text-xs flex items-center gap-1.5 border-red-300 text-red-700 hover:bg-red-50"
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete & <RotateCcw className="w-3.5 h-3.5" /> Rebuild
              </button>
            </div>
            {rebuildProof && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-mono space-y-1">
                <div>Before SHA-256: {rebuildProof.before?.slice(0, 28)}…</div>
                <div>Rebuilt SHA-256: {rebuildProof.after?.slice(0, 28)}…</div>
                <div className="font-bold text-emerald-700">
                  Exact Match: {rebuildProof.match ? 'YES — BIT-FOR-BIT IDENTICAL' : 'REBUILT'}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Exam Centres & Emergency Cancellation (Scenario 3) */}
      <div className="card-white p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Building2 className="w-5 h-5 text-[#1D4ED8]" /> Examination Centres & Capacity (Scenario 3 Cancellation)
          </h3>
          <span className="text-xs text-slate-500">Cancelling moves ONLY affected candidates without disturbing anyone else</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-blue-50 text-[#0F4C81] text-xs uppercase">
              <tr>
                <th className="px-4 py-2.5">Centre</th>
                <th className="px-4 py-2.5">District</th>
                <th className="px-4 py-2.5">Capacity / Shift</th>
                <th className="px-4 py-2.5">Allocated (S1/S2/S3)</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-blue-50">
              {centres.map((c) => {
                const code = String(c.centre_code);
                const s1 = shiftUsage.find((u) => u.centre_code === code && Number(u.shift) === 1)?.used_total || 0;
                const s2 = shiftUsage.find((u) => u.centre_code === code && Number(u.shift) === 2)?.used_total || 0;
                const s3 = shiftUsage.find((u) => u.centre_code === code && Number(u.shift) === 3)?.used_total || 0;
                const cancelled = Boolean(c.cancelled);
                return (
                  <tr key={code} className="hover:bg-blue-50/30">
                    <td className="px-4 py-2.5">
                      <div className="font-semibold text-slate-900">{String(c.name)}</div>
                      <div className="text-xs font-mono text-slate-500">{code}</div>
                    </td>
                    <td className="px-4 py-2.5 font-mono">{String(c.district)}</td>
                    <td className="px-4 py-2.5 text-xs">
                      {String(c.total_seats)} total · {String(c.ground_floor_seats)} GF · {String(c.scribe_rooms)} scribe
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs">
                      {String(s1)} / {String(s2)} / {String(s3)}
                    </td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                          cancelled ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {cancelled ? 'CANCELLED' : 'ACTIVE'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {!cancelled && (
                        <button
                          onClick={() => cancelCentre(code)}
                          disabled={busy}
                          className="text-xs font-semibold text-red-600 hover:bg-red-50 border border-red-200 px-2.5 py-1 rounded-lg inline-flex items-center gap-1"
                        >
                          <AlertOctagon className="w-3.5 h-3.5" /> Emergency Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Merit List & Distributed Trace Explorer */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-white p-6 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-[#0F4C81]">Published Merit List (Top 15)</h3>
            {meritRev && (
              <span className="text-xs font-mono bg-blue-50 text-[#0F4C81] px-2 py-0.5 rounded">
                Rev #{String(meritRev.revision_number)} · {String(meritRev.merit_hash).slice(0, 10)}…
              </span>
            )}
          </div>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-blue-50 text-[#0F4C81] uppercase">
                <tr>
                  <th className="px-3 py-2">Rank</th>
                  <th className="px-3 py-2">Candidate</th>
                  <th className="px-3 py-2">Raw</th>
                  <th className="px-3 py-2">Norm</th>
                  <th className="px-3 py-2">Dept</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-blue-50">
                {meritEntries.map((e) => (
                  <tr key={String(e.candidate_id)}>
                    <td className="px-3 py-2 font-bold text-[#1D4ED8]">#{String(e.rank)}</td>
                    <td className="px-3 py-2 font-mono">{String(e.candidate_id)}</td>
                    <td className="px-3 py-2">{String(e.raw_marks)}</td>
                    <td className="px-3 py-2 font-bold">{String(e.normalised_marks)}</td>
                    <td className="px-3 py-2">
                      {e.selected ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold">
                          {String(e.department_id)}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Correlation Trace Explorer */}
        <div className="card-white p-6 space-y-3">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <GitBranch className="w-5 h-5 text-[#1D4ED8]" /> End-to-End Correlation Trace Explorer
          </h3>
          <div className="space-y-1.5 max-h-40 overflow-y-auto">
            {traces.slice(0, 12).map((t) => (
              <button
                key={String(t.correlation_id)}
                onClick={() => inspectTrace(String(t.correlation_id))}
                className="w-full text-left px-3 py-2 rounded-lg bg-blue-50/40 hover:bg-blue-50 border border-blue-100 text-xs flex items-center justify-between"
              >
                <span className="font-mono text-[#0F4C81] font-semibold">{String(t.correlation_id)}</span>
                <span className="text-slate-500">
                  {String(t.span_count)} spans ({String(t.services)})
                </span>
              </button>
            ))}
          </div>
          {selectedTrace && (
            <div className="p-3 rounded-xl bg-slate-50 border border-blue-100 text-xs space-y-1.5 max-h-44 overflow-y-auto">
              <div className="font-bold text-[#0F4C81] font-mono">Trace: {selectedTrace.correlationId}</div>
              {selectedTrace.spans.map((s, idx) => (
                <div key={idx} className="flex items-center justify-between font-mono text-[11px]">
                  <span>
                    <strong className="text-[#1D4ED8]">{String(s.service)}</strong> · {String(s.operation)}
                  </span>
                  <span className={s.status === 'OK' ? 'text-emerald-700' : 'text-red-700'}>{String(s.status)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
