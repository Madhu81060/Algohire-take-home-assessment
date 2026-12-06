export const API_URL =
  import.meta.env.VITE_API_URL !== undefined
    ? import.meta.env.VITE_API_URL
    : typeof window !== 'undefined' &&
        window.location.hostname !== 'localhost' &&
        window.location.hostname !== '127.0.0.1'
      ? ''
      : 'http://127.0.0.1:4000';

export interface DemoUser {
  key: string;
  name: string;
  role: 'CANDIDATE' | 'ADMIN' | 'EXPERT' | 'REVIEWER' | 'DEPARTMENT' | 'HELPDESK';
  email: string;
  candidateId?: string;
  departmentId?: string;
  description: string;
}

export interface AuthSession {
  token: string;
  user: {
    userId: string;
    role: DemoUser['role'];
    candidateId?: string;
    departmentId?: string;
    name: string;
  };
}

export async function apiFetch<T = unknown>(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; correlationId?: string } = {}
): Promise<{ ok: boolean; status: number; data: T; correlationId: string }> {
  const corr = opts.correlationId || `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const headers: Record<string, string> = {
    'x-correlation-id': corr,
  };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(`${API_URL}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }

  return {
    ok: res.ok,
    status: res.status,
    data: parsed as T,
    correlationId: res.headers.get('x-correlation-id') || corr,
  };
}
