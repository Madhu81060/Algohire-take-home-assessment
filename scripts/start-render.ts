/**
 * Single-command cloud entrypoint (`npm start`) for Render.com / Railway free tier.
 * Boots all microservices & workers in low-memory mode and auto-seeds demo data once healthy.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT =
  path.basename(path.resolve(__dirname, '..')) === 'dist'
    ? path.resolve(__dirname, '../..')
    : path.resolve(__dirname, '..');

const port = process.env.PORT || '4000';
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PORT: port,
  SERVE_FRONTEND_DIST: 'true',
  LOW_MEMORY_MODE: 'true',
  STORAGE_DRIVER: 'local',
  BROKER_DRIVER: 'local',
  OBJECT_STORE_DRIVER: 'local',
  NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=48',
  API_URL: `http://127.0.0.1:${port}`,
  PUBLIC_BASE_URL: process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`,
};

const supervisor = spawn(process.execPath, [path.join(ROOT, 'dist', 'scripts', 'start-local.js')], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});

// Seed demo data automatically once gateway is reachable
setTimeout(() => {
  const seeder = spawn(process.execPath, [path.join(ROOT, 'dist', 'scripts', 'seed.js')], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });
  seeder.on('exit', (code) => {
    console.log(`[start-render] seeder finished (code=${code})`);
  });
}, 4000);

supervisor.on('exit', (code) => {
  process.exit(code ?? 1);
});
