'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  FileText,
  Download,
  Camera,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Award,
  Bell,
  QrCode,
  Scale,
  RefreshCw,
} from 'lucide-react';
import { API_URL, apiFetch, type AuthSession } from '@/lib/api';

interface Props {
  session: AuthSession;
  onToast: (msg: string) => void;
}

export function CandidatePortal({ session, onToast }: Props) {
  const candidateId = session.user.candidateId || 'CAND-2026-00001';
  const [appData, setAppData] = useState<Record<string, unknown> | null>(null);
  const [admitData, setAdmitData] = useState<Record<string, unknown> | null>(null);
  const [resultData, setResultData] = useState<Record<string, unknown> | null>(null);
  const [objections, setObjections] = useState<Array<Record<string, unknown>>>([]);
  const [notifications, setNotifications] = useState<Array<Record<string, unknown>>>([]);
  const [objQNo, setObjQNo] = useState('7');
  const [objClaim, setObjClaim] = useState('B');
  const [objReason, setObjReason] = useState('Standard textbook formula yields Option B.');
  const [busy, setBusy] = useState(false);

  const [loading, setLoading] = useState(true);

  const loadAll = async () => {
    setLoading(true);
    const [a, c, r, o, n] = await Promise.all([
      apiFetch<Record<string, unknown>>(`/api/applications/${candidateId}`, { token: session.token }),
      apiFetch<Record<string, unknown>>(`/api/admit-cards/${candidateId}/status`, { token: session.token }),
      apiFetch<Record<string, unknown>>(`/api/results/${candidateId}`, { token: session.token }),
      apiFetch<{ objections: Array<Record<string, unknown>> }>(`/api/objections`, { token: session.token }),
      apiFetch<{ notifications: Array<Record<string, unknown>> }>(`/api/notifications/candidate/${candidateId}`, {
        token: session.token,
      }),
    ]);
    setAppData(a.ok ? a.data : null);
    setAdmitData(c.ok ? c.data : null);
    setResultData(r.data);
    setObjections(o.ok ? o.data.objections || [] : []);
    setNotifications(n.ok ? n.data.notifications || [] : []);
    setLoading(false);
  };

  useEffect(() => {
    setAppData(null);
    setAdmitData(null);
    setResultData(null);
    void loadAll();
  }, [candidateId, session.token]);

  const handlePhotoUpdate = async () => {
    setBusy(true);
    const res = await apiFetch(`/api/applications/${candidateId}/photo`, {
      method: 'PUT',
      token: session.token,
      body: { photoBase64: btoa(`NEW_CANDIDATE_PHOTO_${Date.now()}`) },
    });
    if (res.ok) {
      onToast(`Photo updated! Priority-1 urgent admit card reissue triggered (Correlation: ${res.correlationId}). Old QR immediately revoked.`);
      setTimeout(() => void loadAll(), 700);
    } else {
      onToast('Photo update failed');
    }
    setBusy(false);
  };

  const handlePayFee = async () => {
    setBusy(true);
    const res = await apiFetch(`/api/applications/${candidateId}/pay`, {
      method: 'POST',
      token: session.token,
      body: { idempotencyKey: `ui-pay-${candidateId}` },
    });
    onToast(res.ok ? `Fee status verified (${res.correlationId})` : 'Payment pending reconciliation');
    await loadAll();
    setBusy(false);
  };

  const handleFileObjection = async () => {
    setBusy(true);
    const shift = Number((admitData as { shift?: number })?.shift || 1);
    const res = await apiFetch(`/api/objections`, {
      method: 'POST',
      token: session.token,
      body: {
        candidateId,
        shift,
        qNo: Number(objQNo),
        claimedOption: objClaim,
        rationale: objReason,
      },
    });
    if (res.ok) {
      onToast(`Objection filed for Shift ${shift} Q${objQNo} (₹100 fee recorded; refunded 1x if upheld).`);
      await loadAll();
    } else {
      onToast('Could not file objection');
    }
    setBusy(false);
  };

  const handleDownloadPdf = async () => {
    const res = await fetch(`${API_URL}/api/admit-cards/${candidateId}/pdf`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    if (!res.ok) {
      onToast('Admit card PDF is still generating — try again shortly.');
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ParikshaHub_AdmitCard_${candidateId}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const application = (appData?.application || {}) as Record<string, unknown>;
  const activeCard = (admitData?.activeCard || null) as Record<string, unknown> | null;
  const cardHistory = (admitData?.cardHistory || []) as Array<Record<string, unknown>>;
  const markChanges = (resultData?.markChanges || []) as Array<{ qNo: number; from: string; to: string; deltaChange: number }>;
  const revHistory = (resultData?.revisionHistory || []) as Array<Record<string, unknown>>;

  return (
    <div className="space-y-6">
      {/* Top Banner — High-contrast Civic Blue gradient with crisp white typography */}
      <div className="rounded-2xl shadow-md p-6 bg-gradient-to-r from-[#0F4C81] to-[#1D4ED8] text-white">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <span className="text-xs font-semibold uppercase tracking-wider bg-white/20 text-white px-2.5 py-1 rounded-full">
              Candidate Portal · Strict Invariant 10 Isolation
            </span>
            <h2 className="text-2xl font-bold mt-2 text-white">
              {loading ? session.user.name : String(application.full_name || session.user.name)}
            </h2>
            <p className="text-blue-100 text-sm mt-0.5">
              Candidate ID: <span className="font-mono font-semibold text-white">{candidateId}</span> · DOB:{' '}
              {String(application.date_of_birth || '—')} · District Prefs:{' '}
              {[application.district_pref_1, application.district_pref_2, application.district_pref_3].filter(Boolean).join(' → ') || '—'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void loadAll()}
              className="bg-white/20 hover:bg-white/30 border border-white/30 text-white text-sm font-semibold px-3.5 py-2 rounded-lg flex items-center gap-1.5"
            >
              <RefreshCw className="w-4 h-4" /> Refresh
            </button>
            <button
              onClick={handlePhotoUpdate}
              disabled={busy}
              className="bg-white text-[#0F4C81] hover:bg-blue-50 text-sm font-semibold px-4 py-2 rounded-lg flex items-center gap-1.5 shadow-sm"
            >
              <Camera className="w-4 h-4" /> Update Photo (Priority Reissue)
            </button>
          </div>
        </div>
      </div>

      {/* Application & Admit Card Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Application & Fee */}
        <div className="card-white p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
              <FileText className="w-5 h-5 text-[#1D4ED8]" /> Application & Fee Status
            </h3>
            <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
              {String(application.fee_status || 'PENDING')}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-3 text-sm bg-blue-50/50 rounded-xl p-4 border border-blue-100">
            <div>
              <span className="text-xs text-slate-500 block">Application ID</span>
              <span className="font-mono font-semibold">{String(application.application_id || '—')}</span>
            </div>
            <div>
              <span className="text-xs text-slate-500 block">Fee Waiver</span>
              <span className="font-semibold">{application.fee_waived ? 'Eligible (₹0)' : 'Standard (₹500)'}</span>
            </div>
            <div>
              <span className="text-xs text-slate-500 block">Accessibility Needs</span>
              <span className="font-semibold">
                {application.needs_ground_floor ? 'Ground Floor' : 'Standard'}
                {application.needs_scribe ? ' + Scribe' : ''}
              </span>
            </div>
            <div>
              <span className="text-xs text-slate-500 block">Photo Version / Hash</span>
              <span className="font-mono text-xs font-semibold">
                v{String(application.photo_version || 1)} · {String(application.photo_hash || '').slice(0, 12)}…
              </span>
            </div>
          </div>
          {application.fee_status !== 'PAID' && (
            <button onClick={handlePayFee} disabled={busy} className="btn-blue w-full">
              Pay Exam Fee ₹500 (Idempotent)
            </button>
          )}
        </div>

        {/* Admit Card Status & PDF */}
        <div className="card-white p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
              <QrCode className="w-5 h-5 text-[#1D4ED8]" /> Admit Card & Live QR
            </h3>
            <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-blue-50 text-[#1D4ED8] border border-blue-200">
              {String(admitData?.status || 'NOT_STARTED')} · v{String(admitData?.currentVersion || 0)}
            </span>
          </div>

          {admitData ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-sm bg-blue-50/50 rounded-xl p-4 border border-blue-100">
                <div>
                  <span className="text-xs text-slate-500 block">Assigned Centre</span>
                  <span className="font-semibold text-slate-900">
                    {String(admitData.centreName)} ({String(admitData.centreCode)})
                  </span>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Shift & Queue Priority</span>
                  <span className="font-semibold">
                    Shift {String(admitData.shift)} · {String(admitData.priority)}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <button onClick={handleDownloadPdf} className="btn-blue flex items-center gap-1.5 text-sm">
                  <Download className="w-4 h-4" /> Download Official PDF
                </button>
                {activeCard?.qr_token ? (
                  <Link
                    href={`/verify?token=${encodeURIComponent(String(activeCard.qr_token))}`}
                    className="btn-outline-blue flex items-center gap-1.5 text-sm"
                  >
                    <QrCode className="w-4 h-4" /> Verify Active QR
                  </Link>
                ) : null}
              </div>

              {cardHistory.length > 0 && (
                <div className="text-xs space-y-1 pt-2 border-t border-blue-100">
                  <div className="font-semibold text-slate-500 uppercase">Card Version History (Invariant 8)</div>
                  {cardHistory.map((h) => (
                    <div key={String(h.cardId)} className="flex items-center justify-between gap-2 py-1">
                      <span className="font-mono text-slate-700">
                        v{String(h.version)} · {h.status === 'ACTIVE' ? String(h.reason) : `Superseded/Revoked (${String(h.reason)})`}
                      </span>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded font-bold ${
                          h.status === 'ACTIVE'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-red-50 text-red-700 line-through'
                        }`}
                      >
                        {String(h.status)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-slate-500">Seat allocation or admit card generation not yet started.</p>
          )}
        </div>
      </div>

      {/* Results & Mark-Change Transparency */}
      <div className="card-white p-6 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="font-bold text-[#0F4C81] text-lg flex items-center gap-2">
            <Award className="w-5 h-5 text-[#1D4ED8]" /> Result, Normalisation & Mark Breakdown
          </h3>
          {resultData?.published ? (
            <span className="text-xs font-bold px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
              Published · Revision #{String(resultData.revisionNumber)}
            </span>
          ) : (
            <span className="text-xs font-bold px-3 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200 flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" /> Not Live Before Announced Minute
            </span>
          )}
        </div>

        {resultData?.published ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-100">
                <div className="text-xs text-slate-500">Provisional Raw</div>
                <div className="text-xl font-bold text-slate-800">{String(resultData.provisionalRawMarks)}</div>
              </div>
              <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-100">
                <div className="text-xs text-slate-500">Final Raw Marks</div>
                <div className="text-xl font-bold text-[#0F4C81]">{String(resultData.rawMarks)}</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#0F4C81] text-white">
                <div className="text-xs text-blue-100">Normalised Marks</div>
                <div className="text-2xl font-bold">{String(resultData.normalisedMarks)}</div>
              </div>
              <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-100">
                <div className="text-xs text-slate-500">Merit Rank</div>
                <div className="text-xl font-bold text-[#1D4ED8]">
                  #{String(resultData.rank)}
                  {resultData.previousRank ? (
                    <span className="text-xs text-slate-500 font-normal ml-1">(prev #{String(resultData.previousRank)})</span>
                  ) : null}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-100">
                <div className="text-xs text-slate-500">Selection Status</div>
                <div className="text-sm font-bold text-emerald-700 mt-1">
                  {resultData.selected ? `SELECTED (${String(resultData.departmentId)})` : 'Not in top cut-off'}
                </div>
              </div>
            </div>

            {/* Cryptographic Lineage (Invariant 5) */}
            <div className="text-xs bg-slate-50 border border-slate-200 rounded-xl p-3 flex flex-wrap gap-4 font-mono text-slate-600">
              <span>
                <strong>Sheet Image SHA-256:</strong>{' '}
                {String((resultData.lineage as Record<string, unknown>)?.sheetImageSha256 || '').slice(0, 20)}…
              </span>
              <span>
                <strong>Answer Key:</strong> v{String((resultData.lineage as Record<string, unknown>)?.answerKeyVersion)}
              </span>
              <span>
                <strong>Normalisation:</strong> v{String((resultData.lineage as Record<string, unknown>)?.normalisationVersion)}
              </span>
            </div>

            {/* Why my marks changed (Scenario 10) */}
            {markChanges.length > 0 && (
              <div className="border border-blue-100 rounded-xl overflow-hidden">
                <div className="bg-blue-50 px-4 py-2 text-xs font-bold text-[#0F4C81] uppercase">
                  Why Your Marks Changed Between Provisional & Final Key
                </div>
                <div className="divide-y divide-blue-50 text-sm">
                  {markChanges.map((ch) => (
                    <div key={ch.qNo} className="px-4 py-2 flex items-center justify-between">
                      <span>
                        Question <strong>Q{ch.qNo}</strong>: {ch.from} → <strong>{ch.to}</strong>
                      </span>
                      <span className={`font-bold ${ch.deltaChange >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                        {ch.deltaChange >= 0 ? `+${ch.deltaChange}` : ch.deltaChange} marks
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Revision Audit Trail (Invariant 7) */}
            {revHistory.length > 0 && (
              <div className="text-xs space-y-1">
                <div className="font-bold text-slate-500 uppercase">Published Revision History (Invariant 7)</div>
                {revHistory.map((rev) => (
                  <div key={String(rev.revisionNumber)} className="flex items-center justify-between bg-blue-50/40 px-3 py-2 rounded-lg">
                    <span>
                      <strong>Rev #{String(rev.revisionNumber)}</strong>: {String(rev.reason)}
                    </span>
                    <span className="font-mono text-[#0F4C81]">
                      Normalised: {String(rev.normalisedMarks)} · Rank #{String(rev.rank)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-amber-50/60 border border-amber-200 text-sm text-amber-900 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              {String(resultData?.message || 'Results are locked until the announced publication minute.')}
              {resultData?.scheduledPublishAt ? ` Scheduled: ${String(resultData.scheduledPublishAt)}` : ''}
            </span>
          </div>
        )}
      </div>

      {/* Objections & Notifications Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Objections */}
        <div className="card-white p-6 space-y-4">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Scale className="w-5 h-5 text-[#1D4ED8]" /> Answer Key Objections (₹100 · Exact-Once Refund)
          </h3>
          <div className="grid grid-cols-3 gap-2">
            <input
              value={objQNo}
              onChange={(e) => setObjQNo(e.target.value)}
              placeholder="Q No"
              className="rounded-lg border border-blue-200 px-3 py-2 text-sm"
            />
            <select
              value={objClaim}
              onChange={(e) => setObjClaim(e.target.value)}
              className="rounded-lg border border-blue-200 px-3 py-2 text-sm bg-white"
            >
              <option value="A">Option A</option>
              <option value="B">Option B</option>
              <option value="C">Option C</option>
              <option value="D">Option D</option>
            </select>
            <button onClick={handleFileObjection} disabled={busy} className="btn-blue text-sm">
              File (₹100)
            </button>
          </div>
          <input
            value={objReason}
            onChange={(e) => setObjReason(e.target.value)}
            placeholder="Supporting rationale..."
            className="w-full rounded-lg border border-blue-200 px-3 py-2 text-sm"
          />

          <div className="space-y-2 max-h-48 overflow-y-auto">
            {objections.map((o) => (
              <div key={String(o.objection_id)} className="p-3 rounded-xl bg-blue-50/50 border border-blue-100 text-xs flex items-center justify-between">
                <div>
                  <div className="font-bold text-[#0F4C81]">
                    Shift {String(o.shift)} · Q{String(o.q_no)} (Claimed {String(o.claimed_option)})
                  </div>
                  <div className="text-slate-600">{String(o.rationale)}</div>
                </div>
                <div className="text-right">
                  <span className="font-bold px-2 py-0.5 rounded bg-white border border-blue-200">{String(o.status)}</span>
                  <div className="text-emerald-700 font-semibold mt-1">
                    {o.refund_status === 'REFUNDED' ? `Refunded ₹100 (${String(o.refund_count)}x)` : 'Fee ₹100'}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Notifications */}
        <div className="card-white p-6 space-y-4">
          <h3 className="font-bold text-[#0F4C81] flex items-center gap-2">
            <Bell className="w-5 h-5 text-[#1D4ED8]" /> Candidate Notifications (SMS & WhatsApp Fallback)
          </h3>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {notifications.length === 0 ? (
              <p className="text-sm text-slate-500">No notifications dispatched yet.</p>
            ) : (
              notifications.map((n) => (
                <div key={String(n.delivery_id)} className="p-3 rounded-xl bg-blue-50/50 border border-blue-100 text-xs space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-[#0F4C81]">{String(n.channel)}</span>
                    <span className="px-2 py-0.5 rounded-full bg-white border border-blue-200 font-semibold flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-emerald-600" /> {String(n.status)}
                    </span>
                  </div>
                  <p className="text-slate-700">{String(n.message)}</p>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
