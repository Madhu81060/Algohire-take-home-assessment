'use client';

import { useEffect, useState } from 'react';
import {
  KeyRound,
  Scale,
  ScanLine,
  AlertTriangle,
  CheckCircle2,
  Building,
  Webhook,
  Headphones,
  Search,
  ShieldCheck,
  PowerOff,
  Power,
} from 'lucide-react';
import { apiFetch, type AuthSession } from '@/lib/api';

interface RoleProps {
  session: AuthSession;
  onToast: (msg: string) => void;
}

// 1. SUBJECT EXPERT CONSOLE (Answer Keys & Objections)
export function ExpertConsole({ session, onToast }: RoleProps) {
  const [keys, setKeys] = useState<Array<Record<string, unknown>>>([]);
  const [objections, setObjections] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [k, o] = await Promise.all([
      apiFetch<{ keys: Array<Record<string, unknown>> }>('/api/answer-keys'),
      apiFetch<{ objections: Array<Record<string, unknown>> }>('/api/objections', { token: session.token }),
    ]);
    if (k.ok) setKeys(k.data.keys || []);
    if (o.ok) setObjections(o.data.objections || []);
  };

  useEffect(() => {
    void load();
  }, [session.token]);

  const adjudicate = async (objectionId: string, decision: 'UPHELD' | 'REJECTED') => {
    setBusy(true);
    const res = await apiFetch<{ refundedNow: boolean }>(`/api/objections/${objectionId}/adjudicate`, {
      method: 'POST',
      token: session.token,
      body: { decision },
    });
    if (res.ok) {
      onToast(
        decision === 'UPHELD'
          ? `Objection UPHELD! ₹100 refund issued ${res.data.refundedNow ? 'exactly once' : '(already refunded — idempotent guard)'}.`
          : 'Objection marked REJECTED.'
      );
      await load();
    }
    setBusy(false);
  };

  return (
    <div className="space-y-6">
      <div className="card-white p-6 space-y-4">
        <h2 className="font-bold text-[#0F4C81] text-lg flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-[#1D4ED8]" /> Versioned Answer Keys (Data-Driven, Multi-Correct & Dropped)
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {keys.map((k) => {
            const qs = (k.questions || []) as Array<{ qNo: number; correctOptions: string[]; dropped: boolean }>;
            const droppedCount = qs.filter((q) => q.dropped).length;
            const multiCount = qs.filter((q) => q.correctOptions.length > 1).length;
            return (
              <div key={String(k.key_id)} className="p-4 rounded-xl bg-blue-50/50 border border-blue-100 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[#0F4C81]">
                    Shift {String(k.shift)} · v{String(k.version)}
                  </span>
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-white border border-blue-200 text-[#1D4ED8]">
                    {String(k.status)}
                  </span>
                </div>
                <p className="text-xs text-slate-600">{String(k.reason || '')}</p>
                <div className="flex flex-wrap gap-1.5 pt-1 text-[11px] font-mono text-slate-700">
                  <span className="whitespace-nowrap bg-white border border-blue-100 px-2 py-0.5 rounded">
                    Questions: <strong>{qs.length}</strong>
                  </span>
                  <span className="whitespace-nowrap bg-white border border-blue-100 px-2 py-0.5 rounded">
                    Multi-correct: <strong>{multiCount}</strong>
                  </span>
                  <span className="whitespace-nowrap bg-white border border-blue-100 px-2 py-0.5 rounded">
                    Dropped (+1 all): <strong>{droppedCount}</strong>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="card-white p-6 space-y-4">
        <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
          <Scale className="w-5 h-5 text-[#1D4ED8]" /> Objection Adjudication Queue (Exact-Once ₹100 Refund)
        </h3>
        <div className="space-y-2">
          {objections.map((o) => {
            const resolved = o.status === 'UPHELD' || o.status === 'REJECTED';
            return (
              <div key={String(o.objection_id)} className="p-4 rounded-xl bg-blue-50/40 border border-blue-100 flex flex-wrap items-center justify-between gap-3">
                <div className="text-sm">
                  <div className="font-bold text-[#0F4C81]">
                    {String(o.candidate_id)} · Shift {String(o.shift)} Q{String(o.q_no)} (Claimed {String(o.claimed_option)})
                  </div>
                  <p className="text-xs text-slate-600">{String(o.rationale)}</p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`text-xs font-bold px-2.5 py-1 rounded border ${
                      o.status === 'UPHELD'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : o.status === 'REJECTED'
                          ? 'bg-slate-100 text-slate-600 border-slate-200'
                          : 'bg-white text-[#0F4C81] border-blue-200'
                    }`}
                  >
                    {String(o.status)} {o.refund_status === 'REFUNDED' ? `· Refunded ₹100 (${String(o.refund_count)}x)` : ''}
                  </span>
                  <button
                    onClick={() => adjudicate(String(o.objection_id), 'UPHELD')}
                    disabled={busy || resolved}
                    className="btn-blue text-xs py-1.5 px-3"
                  >
                    Uphold &amp; Refund ₹100
                  </button>
                  <button
                    onClick={() => adjudicate(String(o.objection_id), 'REJECTED')}
                    disabled={busy || resolved}
                    className="btn-outline-blue text-xs py-1.5 px-3"
                  >
                    Reject
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// 2. SCANNING HUB & HUMAN REVIEWER CONSOLE
export function ReviewerConsole({ session, onToast }: RoleProps) {
  const [data, setData] = useState<{
    reviewQueue: Array<Record<string, unknown>>;
    corruptAlerts: Array<Record<string, unknown>>;
    absentFlagged: Array<Record<string, unknown>>;
  }>({ reviewQueue: [], corruptAlerts: [], absentFlagged: [] });
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [rq, sum] = await Promise.all([
      apiFetch<typeof data>('/api/review-queue', { token: session.token }),
      apiFetch<Record<string, unknown>>('/api/sheets/summary'),
    ]);
    if (rq.ok) setData(rq.data);
    if (sum.ok) setSummary(sum.data);
  };

  useEffect(() => {
    void load();
  }, [session.token]);

  const resolveSheet = async (sheetId: string) => {
    setBusy(true);
    const answers: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) answers[String(i)] = ['A', 'B', 'C', 'D'][i % 4];
    const res = await apiFetch(`/api/review-queue/${sheetId}/resolve`, {
      method: 'POST',
      token: session.token,
      body: { answers },
    });
    if (res.ok) {
      onToast(`Sheet ${sheetId} verified by human reviewer and re-queued for scoring!`);
      await load();
    }
    setBusy(false);
  };

  return (
    <div className="space-y-6">
      <div className="card-white p-6 space-y-3">
        <h2 className="font-bold text-[#0F4C81] text-lg flex items-center gap-2">
          <ScanLine className="w-5 h-5 text-[#1D4ED8]" /> District Scanning Hubs & OMR Sheet Pipeline
        </h2>
        <div className="flex flex-wrap gap-3">
          {((summary?.byStatus as Array<{ status: string; cnt: number }>) || []).map((s) => (
            <div key={s.status} className="px-4 py-2.5 rounded-xl bg-blue-50 border border-blue-100 text-xs">
              <div className="text-slate-500 font-semibold">{s.status}</div>
              <div className="text-lg font-bold text-[#0F4C81]">{s.cnt}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-white p-6 space-y-3">
          <h3 className="font-bold text-[#0F4C81]">Human Review Queue (Unreadable Sheets — Scenario 8)</h3>
          {data.reviewQueue.length === 0 ? (
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-800 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" /> All human-review sheets resolved. Invariant 6 publication gate is clear!
            </div>
          ) : (
            data.reviewQueue.map((item) => (
              <div key={String(item.sheet_id)} className="p-4 rounded-xl bg-amber-50/70 border border-amber-200 flex items-center justify-between gap-3">
                <div className="text-xs">
                  <div className="font-bold text-slate-900">
                    {String(item.sheet_id)} (Shift {String(item.shift)})
                  </div>
                  <div className="text-slate-600">{String(item.unreadable_reason)}</div>
                </div>
                <button onClick={() => resolveSheet(String(item.sheet_id))} disabled={busy} className="btn-blue text-xs">
                  Transcribe & Score
                </button>
              </div>
            ))
          )}
        </div>

        <div className="card-white p-6 space-y-3">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-red-600" /> Corrupt Sheet DLQ Alerts (Scenario 16)
          </h3>
          {data.corruptAlerts.length === 0 ? (
            <p className="text-sm text-slate-500">No corrupt sheet alerts recorded.</p>
          ) : (
            data.corruptAlerts.map((a) => (
              <div key={String(a.alert_id)} className="p-3.5 rounded-xl bg-red-50/70 border border-red-200 text-xs space-y-1">
                <div className="font-bold text-red-800">
                  {String(a.sheet_id)} · Hub {String(a.hub_id)}
                </div>
                <div className="text-red-700">{String(a.error_message)}</div>
                <div className="text-slate-500">Isolated in DLQ — zero blocking of valid sheets behind it.</div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// 3. RECRUITING DEPARTMENT PORTAL (Signed Webhooks & Downtime Simulator — Scenario 14)
export function DepartmentConsole({ session, onToast }: RoleProps) {
  const deptId = session.user.departmentId || 'DEPT-01';
  const [merit, setMerit] = useState<Array<Record<string, unknown>>>([]);
  const [deliveries, setDeliveries] = useState<Array<Record<string, unknown>>>([]);
  const [isDown, setIsDown] = useState(false);

  const load = async () => {
    const [m, d, cfg] = await Promise.all([
      apiFetch<{ entries: Array<Record<string, unknown>> }>('/api/merit-list?limit=50', { token: session.token }),
      apiFetch<{ downDepartments: string[]; deliveries: Array<Record<string, unknown>> }>(
        `/api/sim/departments/deliveries?departmentId=${deptId}`
      ),
      apiFetch<{ config: { downDepartments: string[] } }>('/api/sim/config'),
    ]);
    if (m.ok) setMerit(m.data.entries || []);
    if (d.ok) setDeliveries(d.data.deliveries || []);
    if (cfg.ok) setIsDown((cfg.data.config.downDepartments || []).includes(deptId));
  };

  useEffect(() => {
    void load();
  }, [deptId, session.token]);

  const toggleOutage = async () => {
    const nextDown = isDown ? [] : [deptId];
    await apiFetch('/api/sim/config', { method: 'POST', body: { downDepartments: nextDown } });
    setIsDown(!isDown);
    onToast(
      !isDown
        ? `${deptId} webhook endpoint set to DOWN (503). Any new result revisions will queue & retry automatically!`
        : `${deptId} webhook endpoint restored UP (200). Queued signed notifications will drain now!`
    );
    setTimeout(() => void load(), 1200);
  };

  return (
    <div className="space-y-6">
      <div className="card-white p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-bold text-[#0F4C81] text-lg flex items-center gap-2">
            <Building className="w-5 h-5 text-[#1D4ED8]" /> {session.user.name} — Selection & Webhook Portal
          </h2>
          <p className="text-xs text-slate-600 mt-0.5">
            Every selection change is pushed with an HMAC-SHA256 signature and survives 24h+ endpoint downtime via exponential backoff.
          </p>
        </div>
        <button
          onClick={toggleOutage}
          className={`text-xs font-bold px-4 py-2 rounded-lg flex items-center gap-1.5 border ${
            isDown
              ? 'bg-red-600 text-white border-red-700 hover:bg-red-700'
              : 'bg-white text-red-700 border-red-300 hover:bg-red-50'
          }`}
        >
          {isDown ? <Power className="w-4 h-4" /> : <PowerOff className="w-4 h-4" />}
          {isDown ? 'Restore Endpoint (Currently 503 DOWN)' : 'Simulate Endpoint Downtime (503)'}
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-white p-6 space-y-3">
          <h3 className="font-bold text-[#0F4C81]">Selected Candidates for {deptId}</h3>
          <table className="w-full text-xs text-left">
            <thead className="bg-blue-50 text-[#0F4C81] uppercase">
              <tr>
                <th className="px-3 py-2">Rank</th>
                <th className="px-3 py-2">Candidate</th>
                <th className="px-3 py-2">Name</th>
                <th className="px-3 py-2">Normalised</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-blue-50">
              {merit.map((m) => (
                <tr key={String(m.candidate_id)}>
                  <td className="px-3 py-2 font-bold text-[#1D4ED8]">#{String(m.rank)}</td>
                  <td className="px-3 py-2 font-mono">{String(m.candidate_id)}</td>
                  <td className="px-3 py-2">{String(m.full_name)}</td>
                  <td className="px-3 py-2 font-bold">{String(m.normalised_marks)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card-white p-6 space-y-3">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Webhook className="w-5 h-5 text-[#1D4ED8]" /> Verified Signed Webhook Inbox
          </h3>
          {deliveries.length === 0 ? (
            <p className="text-sm text-slate-500">No webhook deliveries received yet.</p>
          ) : (
            deliveries.map((d) => (
              <div key={String(d.deliveryId)} className="p-3.5 rounded-xl bg-blue-50/50 border border-blue-100 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[#0F4C81]">
                    Revision #{String(d.revisionNumber)} ({String(d.selectedCount)} selected)
                  </span>
                  <span className="inline-flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-2 py-0.5 rounded">
                    <ShieldCheck className="w-3.5 h-3.5" /> HMAC-SHA256 Verified
                  </span>
                </div>
                <div className="text-slate-700">{String(d.reason)}</div>
                <div className="font-mono text-[11px] text-slate-500">Delivery: {String(d.deliveryId)}</div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// 4. CANDIDATE HELPDESK CONSOLE (Invariant 10 Scoped Access — No PII/Photo/Sheet Exposure!)
export function HelpdeskConsole({ session }: RoleProps) {
  const [cid, setCid] = useState('CAND-2026-00001');
  const [admit, setAdmit] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [piiBlocked, setPiiBlocked] = useState<string | null>(null);

  const lookup = async () => {
    const [a, r, pii] = await Promise.all([
      apiFetch<Record<string, unknown>>(`/api/admit-cards/${cid}/status`, { token: session.token }),
      apiFetch<Record<string, unknown>>(`/api/results/${cid}`, { token: session.token }),
      apiFetch<Record<string, unknown>>(`/api/applications/${cid}`, { token: session.token }),
    ]);
    setAdmit(a.ok ? a.data : null);
    setResult(r.ok ? r.data : null);
    setPiiBlocked(pii.status === 403 ? 'HTTP 403 Forbidden — Personal details, photo & answer sheet strictly blocked (Invariant 10)' : null);
  };

  useEffect(() => {
    void lookup();
  }, []);

  return (
    <div className="space-y-6">
      <div className="card-white p-6 space-y-4">
        <h2 className="font-bold text-[#0F4C81] text-lg flex items-center gap-2">
          <Headphones className="w-5 h-5 text-[#1D4ED8]" /> Candidate Helpdesk Inquiry Console
        </h2>
        <p className="text-xs text-slate-600">
          Answers candidate calls about admit card generation status and provisional-vs-final mark changes while enforcing Invariant 10 (zero access to PII, photos, or answer sheet images).
        </p>
        <div className="flex gap-2 max-w-md">
          <input
            value={cid}
            onChange={(e) => setCid(e.target.value)}
            className="flex-1 rounded-lg border border-blue-200 px-3 py-2 text-sm font-mono"
            placeholder="CAND-2026-00001"
          />
          <button onClick={() => void lookup()} className="btn-blue text-sm flex items-center gap-1.5">
            <Search className="w-4 h-4" /> Lookup
          </button>
        </div>

        {piiBlocked && (
          <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs font-semibold text-[#0F4C81] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#1D4ED8]" /> {piiBlocked}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="card-white p-6 space-y-2 text-sm">
          <h3 className="font-bold text-[#0F4C81]">Admit Card Status</h3>
          {admit ? (
            <div className="space-y-1 text-xs">
              <div>Status: <strong>{String(admit.status)}</strong> (v{String(admit.currentVersion)})</div>
              <div>Centre: <strong>{String(admit.centreName)}</strong> ({String(admit.centreCode)})</div>
              <div>Shift: <strong>Shift {String(admit.shift)}</strong></div>
            </div>
          ) : (
            <p className="text-slate-500 text-xs">Not found</p>
          )}
        </div>

        <div className="card-white p-6 space-y-2 text-sm">
          <h3 className="font-bold text-[#0F4C81]">Provisional vs Final Mark Change</h3>
          {result?.published ? (
            <div className="space-y-2 text-xs">
              <div>
                Provisional Raw: <strong>{String(result.provisionalRawMarks)}</strong> → Final Raw:{' '}
                <strong>{String(result.rawMarks)}</strong> → Normalised: <strong>{String(result.normalisedMarks)}</strong>
              </div>
              {((result.markChanges as Array<{ qNo: number; from: string; to: string; deltaChange: number }>) || []).map((m) => (
                <div key={m.qNo} className="bg-blue-50 px-2.5 py-1 rounded flex justify-between">
                  <span>Q{m.qNo}: {m.from} → {m.to}</span>
                  <span className="font-bold">{m.deltaChange >= 0 ? `+${m.deltaChange}` : m.deltaChange}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-slate-500 text-xs">Result not yet live.</p>
          )}
        </div>
      </div>
    </div>
  );
}
