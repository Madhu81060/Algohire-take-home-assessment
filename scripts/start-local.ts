import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import express from 'express';
import cors from 'cors';
import path from 'node:path';

interface ProcessDef {
  name: string;
  script: string;
  env?: Record<string, string>;
}

const ROOT =
  path.basename(path.resolve(__dirname, '..')) === 'dist'
    ? path.resolve(__dirname, '../..')
    : path.resolve(__dirname, '..');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const PROCESS_DEFS: ProcessDef[] = [
  { name: 'broker-local', script: 'services/broker-local/src/index.ts' },
  { name: 'simulator-service', script: 'services/simulator-service/src/index.ts' },
  { name: 'application-service', script: 'services/application-service/src/index.ts' },
  { name: 'allocation-service', script: 'services/allocation-service/src/index.ts' },
  { name: 'admitcard-service', script: 'services/admitcard-service/src/index.ts' },
  { name: 'scoring-service', script: 'services/scoring-service/src/index.ts' },
  { name: 'results-service', script: 'services/results-service/src/index.ts' },
  { name: 'notification-service', script: 'services/notification-service/src/index.ts' },
  { name: 'api-gateway', script: 'services/api-gateway/src/index.ts' },
  { name: 'worker-admitcard-1', script: 'workers/admitcard-worker/src/index.ts', env: { WORKER_ID: 'worker-admitcard-1', WORKER_LEASE_MS: '2500' } },
  { name: 'worker-admitcard-2', script: 'workers/admitcard-worker/src/index.ts', env: { WORKER_ID: 'worker-admitcard-2', WORKER_LEASE_MS: '2500' } },
  { name: 'worker-scoring-1', script: 'workers/scoring-worker/src/index.ts', env: { WORKER_ID: 'worker-scoring-1', WORKER_LEASE_MS: '2500' } },
  { name: 'worker-scoring-2', script: 'workers/scoring-worker/src/index.ts', env: { WORKER_ID: 'worker-scoring-2', WORKER_LEASE_MS: '2500' } },
  { name: 'worker-notifications-1', script: 'workers/notification-worker/src/index.ts', env: { WORKER_ID: 'worker-notifications-1' } },
];

const running = new Map<string, ChildProcess>();

function spawnProc(def: ProcessDef): ChildProcess {
  const existing = running.get(def.name);
  if (existing && !existing.killed && existing.exitCode === null) {
    return existing;
  }

  const compiledJs = path.join(ROOT, 'dist', def.script.replace(/\.ts$/, '.js'));
  const args = fs.existsSync(compiledJs) ? [compiledJs] : [TSX_CLI, path.join(ROOT, def.script)];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    shell: false,
    env: {
      ...process.env,
      STORAGE_DRIVER: 'local',
      BROKER_DRIVER: 'local',
      OBJECT_STORE_DRIVER: 'local',
      ...def.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (d: Buffer) => {
    const line = d.toString().trim();
    if (line) console.log(line);
  });
  child.stderr?.on('data', (d: Buffer) => {
    const line = d.toString().trim();
    if (line && !line.includes('ExperimentalWarning')) console.error(`[${def.name}:err] ${line}`);
  });
  child.on('exit', (code) => {
    console.log(`[supervisor] ${def.name} exited (code=${code})`);
  });

  running.set(def.name, child);
  return child;
}

function killProc(name: string): boolean {
  const child = running.get(name);
  if (!child || child.exitCode !== null) return false;
  try {
    child.kill('SIGKILL');
  } catch {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
  }
  return true;
}

async function waitForHealth(url: string, timeoutMs = 20000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (r.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  console.log('[supervisor] Starting ParikshaHub distributed platform (local multi-process mode)...');

  const lowMem = process.env.LOW_MEMORY_MODE === 'true';
  const activeDefs = lowMem
    ? PROCESS_DEFS.filter((d) => !d.name.endsWith('-2'))
    : PROCESS_DEFS;

  // 1. Start broker first
  spawnProc(activeDefs[0]);
  await waitForHealth('http://127.0.0.1:4099/health');

  // 2. Start all microservices & workers
  for (const def of activeDefs.slice(1)) {
    spawnProc(def);
  }

  // Wait for gateway & core services
  const gwPort = process.env.PORT || process.env.GATEWAY_PORT || '4000';
  const ok = await waitForHealth(`http://127.0.0.1:${gwPort}/api/health`, 25000);
  if (!ok) {
    console.error('[supervisor] API Gateway did not come up in time.');
  } else {
    console.log(`[supervisor] All ParikshaHub services are UP at http://127.0.0.1:${gwPort}`);
  }

  // Expose supervisor control API on port 4098 for live fault injection (kill worker / stop scoring-service)
  const supApp = express();
  supApp.use(cors());
  supApp.use(express.json());

  supApp.get('/supervisor/processes', (_req, res) => {
    const list = PROCESS_DEFS.map((d) => {
      const c = running.get(d.name);
      return {
        name: d.name,
        pid: c?.pid || null,
        running: Boolean(c && c.exitCode === null),
      };
    });
    res.json({ processes: list });
  });

  supApp.post('/supervisor/kill/:name', (req, res) => {
    const killed = killProc(req.params.name);
    res.json({ name: req.params.name, killed });
  });

  supApp.post('/supervisor/start/:name', async (req, res) => {
    const def = PROCESS_DEFS.find((d) => d.name === req.params.name);
    if (!def) return res.status(404).json({ error: 'Unknown process' });
    const child = spawnProc(def);
    await new Promise((r) => setTimeout(r, 600));
    res.json({ name: def.name, pid: child.pid, started: true });
  });

  supApp.listen(4098, () => {
    console.log('[supervisor] Process fault-injection control listening on http://127.0.0.1:4098');
  });

  const shutdown = () => {
    console.log('[supervisor] Shutting down all services...');
    for (const def of PROCESS_DEFS) killProc(def.name);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[supervisor] fatal:', err);
  process.exit(1);
});
