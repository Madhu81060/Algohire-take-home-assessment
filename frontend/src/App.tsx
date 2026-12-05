import { useEffect, useState } from 'react';
import {
  Shield,
  Clock,
  QrCode,
  Users,
  CheckCircle2,
  XCircle,
  Sparkles,
} from 'lucide-react';
import { apiFetch, type AuthSession, type DemoUser } from '@/lib/api';
import { CandidatePortal } from '@/components/CandidatePortal';
import { AdminConsole } from '@/components/AdminConsole';
import {
  ExpertConsole,
  ReviewerConsole,
  DepartmentConsole,
  HelpdeskConsole,
} from '@/components/OperationsRoles';
import { VerifyView } from '@/components/VerifyView';

function readRoute() {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  return {
    isVerify: path === '/verify',
    token: params.get('token') || '',
  };
}

export default function App() {
  const [route, setRoute] = useState(readRoute);
  const [demoUsers, setDemoUsers] = useState<DemoUser[]>([]);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [health, setHealth] = useState<{ virtualNow?: string; services?: Record<string, string> }>({});
  const [toast, setToast] = useState<string | null>(null);

  const navigate = (url: string) => {
    window.history.pushState({}, '', url);
    setRoute(readRoute());
  };

  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 5500);
  };

  const refreshHealth = async () => {
    const res = await apiFetch<{ virtualNow: string; services: Record<string, string> }>('/api/health');
    if (res.ok) setHealth(res.data);
  };

  const loginAs = async (demoKey: string) => {
    const res = await apiFetch<AuthSession>('/api/auth/login', {
      method: 'POST',
      body: { demoKey },
    });
    if (res.ok) {
      setSession(res.data);
      showToast(`Signed in as ${res.data.user.name} (${res.data.user.role})`);
    }
  };

  useEffect(() => {
    void refreshHealth();
    void (async () => {
      const u = await apiFetch<{ users: DemoUser[] }>('/api/auth/demo-users');
      if (u.ok) {
        setDemoUsers(u.data.users || []);
        await loginAs('admin');
      }
    })();
    const id = setInterval(() => void refreshHealth(), 6000);
    return () => clearInterval(id);
  }, []);

  if (route.isVerify) {
    return <VerifyView initialToken={route.token} onNavigateHome={() => navigate('/')} />;
  }

  const services = health.services || {};

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FBFF]">
      {/* Authoritative White & Civic Blue Top Bar */}
      <header className="bg-white border-b border-blue-100 sticky top-0 z-30 shadow-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#0F4C81] to-[#1D4ED8] text-white flex items-center justify-center shadow-sm">
              <Shield className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-extrabold tracking-tight text-[#0F4C81]">ParikshaHub</h1>
                <span className="text-[10px] font-bold uppercase tracking-wider bg-blue-50 text-[#1D4ED8] border border-blue-200 px-2 py-0.5 rounded-full">
                  Saptagiri State Recruitment Board
                </span>
              </div>
              <p className="text-xs text-slate-500">
                Fault-Tolerant State Examination Platform · Event-Driven Microservices
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            {health.virtualNow && (
              <div className="flex items-center gap-1.5 text-xs bg-blue-50 text-[#0F4C81] border border-blue-200 px-3 py-1.5 rounded-lg font-mono">
                <Clock className="w-3.5 h-3.5 text-[#1D4ED8]" />
                <span>{health.virtualNow.replace('T', ' ').slice(0, 19)} UTC</span>
              </div>
            )}
            <button
              onClick={() => navigate('/verify')}
              className="btn-outline-blue text-xs flex items-center gap-1.5 py-1.5 px-3"
            >
              <QrCode className="w-3.5 h-3.5" /> Public QR Verify
            </button>
          </div>
        </div>

        {/* Live Microservice Health Strip */}
        <div className="bg-[#0F4C81] text-white">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-1.5 flex items-center justify-between flex-wrap gap-2 text-[11px]">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="font-semibold text-blue-200 uppercase tracking-wider">Services:</span>
              {Object.entries(services).map(([name, status]) => (
                <span key={name} className="inline-flex items-center gap-1 font-mono">
                  {status === 'UP' ? (
                    <CheckCircle2 className="w-3 h-3 text-emerald-300" />
                  ) : (
                    <XCircle className="w-3 h-3 text-red-300" />
                  )}
                  <span className={status === 'UP' ? 'text-white' : 'text-red-200 font-bold'}>{name}</span>
                </span>
              ))}
            </div>
            <span className="text-blue-200 hidden md:inline">
              Read Model <code className="bg-white/15 px-1.5 py-0.5 rounded text-white">results-service</code> stays UP even if{' '}
              <code className="bg-white/15 px-1.5 py-0.5 rounded text-white">scoring-service</code> stops
            </span>
          </div>
        </div>
      </header>

      {/* Role Switcher Strip */}
      <div className="bg-white border-b border-blue-100">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3 flex items-center gap-2 overflow-x-auto">
          <span className="text-xs font-bold text-[#0F4C81] flex items-center gap-1 shrink-0 mr-1">
            <Users className="w-4 h-4 text-[#1D4ED8]" /> Demo Role Login:
          </span>
          {demoUsers.map((u) => {
            const active = session?.user.name === u.name;
            return (
              <button
                key={u.key}
                onClick={() => void loginAs(u.key)}
                title={u.description}
                className={`shrink-0 text-xs font-semibold px-3 py-1.5 rounded-lg border transition-all ${
                  active
                    ? 'bg-[#1D4ED8] text-white border-[#1D4ED8] shadow-sm'
                    : 'bg-blue-50/50 text-[#0F4C81] border-blue-200 hover:bg-blue-100/70'
                }`}
              >
                {u.role === 'CANDIDATE' ? `${u.name.split(' ')[0]} (Candidate)` : u.role}
              </button>
            );
          })}
        </div>
      </div>

      {/* Floating Non-Occluding Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-md">
          <div className="bg-white border-2 border-[#1D4ED8] text-[#0F4C81] px-4 py-3 rounded-xl text-sm font-medium flex items-center justify-between gap-3 shadow-lg">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#1D4ED8] shrink-0" />
              <span>{toast}</span>
            </div>
            <button
              onClick={() => setToast(null)}
              className="text-xs font-bold text-slate-400 hover:text-[#0F4C81] px-1"
              aria-label="Dismiss notification"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Active Role Workspace */}
      <main className="max-w-7xl mx-auto w-full px-4 sm:px-6 py-6 flex-1">
        {!session ? (
          <div className="card-white p-10 text-center text-[#0F4C81]">
            Connecting to ParikshaHub API Gateway...
          </div>
        ) : session.user.role === 'CANDIDATE' ? (
          <CandidatePortal session={session} onToast={showToast} onVerifyQr={(tok) => navigate(`/verify?token=${encodeURIComponent(tok)}`)} />
        ) : session.user.role === 'ADMIN' ? (
          <AdminConsole session={session} onToast={showToast} onClockChanged={() => void refreshHealth()} />
        ) : session.user.role === 'EXPERT' ? (
          <ExpertConsole session={session} onToast={showToast} />
        ) : session.user.role === 'REVIEWER' ? (
          <ReviewerConsole session={session} onToast={showToast} />
        ) : session.user.role === 'DEPARTMENT' ? (
          <DepartmentConsole session={session} onToast={showToast} />
        ) : (
          <HelpdeskConsole session={session} onToast={showToast} />
        )}
      </main>

      <footer className="bg-white border-t border-blue-100 py-4 text-center text-xs text-slate-500">
        ParikshaHub · Saptagiri State Recruitment Board · React + Vite · 10 Enforced Invariants · 18 Verified Scenarios
      </footer>
    </div>
  );
}
