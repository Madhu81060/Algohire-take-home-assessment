import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import {
  correlationMiddleware,
  getVirtualNow,
  setVirtualNow,
  advanceVirtualTime,
  fetchEvents,
  getQueueStats,
} from '../../../packages/shared/src';

const PORT = Number(process.env.PORT || process.env.GATEWAY_PORT || 4000);
const LOCAL_BROKER_URL = process.env.LOCAL_BROKER_URL || 'http://127.0.0.1:4099';

const TARGETS = {
  application: process.env.APPLICATION_SERVICE_URL || 'http://127.0.0.1:4001',
  allocation: process.env.ALLOCATION_SERVICE_URL || 'http://127.0.0.1:4002',
  admitcard: process.env.ADMITCARD_SERVICE_URL || 'http://127.0.0.1:4003',
  scoring: process.env.SCORING_SERVICE_URL || 'http://127.0.0.1:4004',
  results: process.env.RESULTS_SERVICE_URL || 'http://127.0.0.1:4005',
  notification: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4006',
  simulator: process.env.SIMULATOR_SERVICE_URL || 'http://127.0.0.1:4007',
};

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(correlationMiddleware('api-gateway'));

async function proxyTo(baseUrl: string, targetPath: string, req: express.Request, res: express.Response) {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const url = `${baseUrl}${targetPath}${qs}`;
  const headers: Record<string, string> = {
    'x-correlation-id': req.correlationId,
  };
  if (req.header('authorization')) headers['authorization'] = req.header('authorization')!;
  if (req.header('x-internal-service')) headers['x-internal-service'] = req.header('x-internal-service')!;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    headers['content-type'] = 'application/json';
  }

  try {
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body ?? {}) : undefined,
      signal: AbortSignal.timeout(25000),
    });

    const contentType = upstream.headers.get('content-type') || 'application/json';
    res.status(upstream.status);
    res.setHeader('content-type', contentType);
    const disp = upstream.headers.get('content-disposition');
    if (disp) res.setHeader('content-disposition', disp);

    if (contentType.includes('application/pdf')) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.send(buf);
    }
    const text = await upstream.text();
    return res.send(text);
  } catch (err) {
    return res.status(503).json({
      error: 'Downstream service unavailable',
      target: baseUrl,
      detail: String(err),
      correlationId: req.correlationId,
    });
  }
}

// Aggregate platform health check
app.get('/api/health', async (_req, res) => {
  const checks = await Promise.all(
    Object.entries(TARGETS).map(async ([name, url]) => {
      try {
        const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1200) });
        return [name, r.ok ? 'UP' : 'DEGRADED'] as const;
      } catch {
        return [name, 'DOWN'] as const;
      }
    })
  );
  const services = Object.fromEntries(checks);
  res.json({
    gateway: 'UP',
    virtualNow: (await getVirtualNow()).toISOString(),
    services,
  });
});

// Virtual Clock control (allows testing exact publication minute & deadlines without waiting!)
app.get('/api/clock', async (_req, res) => {
  res.json({ now: (await getVirtualNow()).toISOString() });
});

app.post('/api/clock/set', async (req, res) => {
  const { now } = req.body as { now: string | null };
  const updated = await setVirtualNow(now);
  res.json({ now: updated });
});

app.post('/api/clock/advance', async (req, res) => {
  const { ms = 60000 } = req.body as { ms?: number };
  const updated = await advanceVirtualTime(ms);
  res.json({ now: updated, advancedMs: ms });
});

// Distributed Traces & Event Stream & Queue Stats
app.get('/api/traces', async (_req, res) => {
  try {
    const r = await fetch(`${LOCAL_BROKER_URL}/traces`);
    res.json(await r.json());
  } catch {
    res.json({ traces: [] });
  }
});

app.get('/api/traces/:correlationId', async (req, res) => {
  try {
    const r = await fetch(`${LOCAL_BROKER_URL}/traces/${encodeURIComponent(req.params.correlationId)}`);
    res.json(await r.json());
  } catch {
    res.json({ correlationId: req.params.correlationId, spans: [] });
  }
});

app.get('/api/events', async (req, res) => {
  const sinceSeq = Number(req.query.sinceSeq || 0);
  const eventType = req.query.eventType ? String(req.query.eventType) : undefined;
  const limit = Number(req.query.limit || 200);
  try {
    const data = await fetchEvents({ sinceSeq, eventType, limit });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.get('/api/queues/stats', async (_req, res) => {
  try {
    res.json(await getQueueStats());
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// Route proxies to individual microservices (strict service boundaries!)
app.all(/^\/api\/(auth|applications|payments|invariants\/payments)(.*)/, (req, res) => {
  proxyTo(TARGETS.application, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(centres|allocations|attendance|invariants\/allocation)(.*)/, (req, res) => {
  proxyTo(TARGETS.allocation, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(admit-cards)(.*)/, (req, res) => {
  proxyTo(TARGETS.admitcard, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(scans|review-queue|answer-keys|objections|normalisation|scores|sheets|results\/publish|invariants\/scoring)(.*)/, (req, res) => {
  proxyTo(TARGETS.scoring, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(results|public\/results|merit-list|selections|admin\/merit-list)(.*)/, (req, res) => {
  proxyTo(TARGETS.results, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(notifications|invariants\/notifications)(.*)/, (req, res) => {
  proxyTo(TARGETS.notification, req.path.replace(/^\/api/, ''), req, res);
});

app.all(/^\/api\/(sim|payment)(.*)/, (req, res) => {
  proxyTo(TARGETS.simulator, req.path.replace(/^\/api/, ''), req, res);
});

// Aggregate Invariants Check across all services
app.get('/api/invariants/all', async (_req, res) => {
  const safeFetch = async (url: string) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return await r.json();
    } catch {
      return { unreachable: true };
    }
  };
  const [payments, allocation, scoring, notifications] = await Promise.all([
    safeFetch(`${TARGETS.application}/invariants/payments`),
    safeFetch(`${TARGETS.allocation}/invariants/allocation`),
    safeFetch(`${TARGETS.scoring}/invariants/scoring`),
    safeFetch(`${TARGETS.notification}/invariants/notifications`),
  ]);
  res.json({ payments, allocation, scoring, notifications });
});

// Optional same-origin static serving of the React + Vite build (used in single-URL cloud demo deploys like Render/Railway)
if (process.env.SERVE_FRONTEND_DIST === 'true') {
  const candidates = [
    path.resolve(process.cwd(), 'frontend', 'dist'),
    path.resolve(__dirname, '../../../..', 'frontend', 'dist'),
  ];
  const distDir = candidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (distDir) {
    console.log(`[api-gateway] serving React + Vite frontend from ${distDir}`);
    app.use(express.static(distDir));
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    console.warn(`[api-gateway] SERVE_FRONTEND_DIST=true but frontend/dist not found in:`, candidates);
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[api-gateway] listening on http://0.0.0.0:${PORT}`);
});
