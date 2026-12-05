'use client';

import { useEffect, useState, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ShieldCheck, ShieldAlert, ArrowLeft, QrCode, Search } from 'lucide-react';
import { apiFetch } from '@/lib/api';

function VerifyContent() {
  const params = useSearchParams();
  const [token, setToken] = useState(params.get('token') || '');
  const [mode, setMode] = useState<'ADMIT_CARD' | 'SELECTION'>('ADMIT_CARD');
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);

  const runVerify = async (tok: string, m: 'ADMIT_CARD' | 'SELECTION') => {
    if (!tok.trim()) return;
    setLoading(true);
    const endpoint =
      m === 'ADMIT_CARD'
        ? `/api/admit-cards/verify?token=${encodeURIComponent(tok.trim())}`
        : `/api/selections/verify?token=${encodeURIComponent(tok.trim())}`;
    const res = await apiFetch<Record<string, unknown>>(endpoint);
    setResult(res.data);
    setLoading(false);
  };

  useEffect(() => {
    const t = params.get('token');
    if (t) {
      setToken(t);
      void runVerify(t, 'ADMIT_CARD');
    }
  }, [params]);

  const isValid = Boolean(result?.valid);

  return (
    <div className="min-h-screen bg-[#F8FBFF]">
      <header className="bg-[#0F4C81] text-white border-b border-blue-900">
        <div className="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-white/15 flex items-center justify-center">
              <QrCode className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="font-bold text-lg leading-tight">ParikshaHub Public QR Verifier</h1>
              <p className="text-xs text-blue-100">Saptagiri State Recruitment Board — Instant Credential Check</p>
            </div>
          </div>
          <Link href="/" className="text-sm bg-white text-[#0F4C81] font-semibold px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 hover:bg-blue-50">
            <ArrowLeft className="w-4 h-4" /> Portal Home
          </Link>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-6 py-10 space-y-6">
        <div className="card-white p-6 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div>
              <h2 className="text-lg font-bold text-[#0F4C81]">Verify Admit Card or Selection QR Code</h2>
              <p className="text-sm text-slate-600">
                Cryptographically checks HMAC-SHA256 signature and live revocation registry (Invariant 8).
              </p>
            </div>
            <div className="flex rounded-lg border border-blue-200 overflow-hidden text-xs font-semibold">
              <button
                onClick={() => setMode('ADMIT_CARD')}
                className={`px-3 py-1.5 ${mode === 'ADMIT_CARD' ? 'bg-[#0F4C81] text-white' : 'bg-white text-[#0F4C81]'}`}
              >
                Admit Card QR
              </button>
              <button
                onClick={() => setMode('SELECTION')}
                className={`px-3 py-1.5 ${mode === 'SELECTION' ? 'bg-[#0F4C81] text-white' : 'bg-white text-[#0F4C81]'}`}
              >
                Selection QR
              </button>
            </div>
          </div>

          <div className="flex gap-2">
            <input
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste signed QR token..."
              className="flex-1 rounded-lg border border-blue-200 px-3.5 py-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button onClick={() => runVerify(token, mode)} disabled={loading} className="btn-blue flex items-center gap-1.5">
              <Search className="w-4 h-4" /> {loading ? 'Checking...' : 'Verify'}
            </button>
          </div>
        </div>

        {result && (
          <div
            className={`rounded-2xl border-2 p-6 bg-white shadow-sm ${
              isValid ? 'border-emerald-500' : 'border-red-500'
            }`}
          >
            <div className="flex items-center gap-3 mb-4">
              {isValid ? (
                <ShieldCheck className="w-9 h-9 text-emerald-600" />
              ) : (
                <ShieldAlert className="w-9 h-9 text-red-600" />
              )}
              <div>
                <div className={`text-xl font-bold ${isValid ? 'text-emerald-700' : 'text-red-700'}`}>
                  {isValid ? 'VALID CREDENTIAL' : 'INVALID / REVOKED CREDENTIAL'}
                </div>
                <p className="text-sm text-slate-600">Status: {String(result.status || 'UNKNOWN')}</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm bg-blue-50/50 rounded-xl p-4 border border-blue-100">
              {Object.entries(result).map(([k, v]) => (
                <div key={k}>
                  <span className="text-xs uppercase tracking-wider text-slate-500 block">{k}</span>
                  <span className="font-semibold text-slate-900 break-all">{String(v ?? '—')}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default function VerifyPage() {
  return (
    <Suspense fallback={<div className="p-10 text-center text-[#0F4C81]">Loading verifier...</div>}>
      <VerifyContent />
    </Suspense>
  );
}
