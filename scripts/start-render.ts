/**
 * Single-process, low-memory cloud entrypoint (`npm start`) for Render.com Free Tier (512 MB RAM).
 *
 * - Runs every microservice on its own isolated internal HTTP port (127.0.0.1:4001..4007 & :4099)
 *   with its own isolated SQLite database (no cross-service DB sharing).
 * - Binds ONLY api-gateway on 0.0.0.0:$PORT so Render routes 100% of public traffic to api-gateway,
 *   serving both the White & Blue React+Vite SPA (/) and all /api/* routes cleanly under ~100 MB RAM.
 * - Automatically seeds demo data once healthy.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

const ROOT =
  path.basename(path.resolve(__dirname, '..')) === 'dist'
    ? path.resolve(__dirname, '../..')
    : path.resolve(__dirname, '..');

const port = process.env.PORT || '4000';
process.env.PORT = port;
process.env.SERVE_FRONTEND_DIST = 'true';
process.env.STORAGE_DRIVER = 'local';
process.env.BROKER_DRIVER = 'local';
process.env.OBJECT_STORE_DRIVER = 'local';
process.env.BIND_HOST = '127.0.0.1';
process.env.API_URL = `http://127.0.0.1:${port}`;
process.env.PUBLIC_BASE_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;

function loadModule(relFromDist: string) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require(path.join(ROOT, 'dist', relFromDist));
}

async function main() {
  console.log(`[start-render] Booting ParikshaHub single-process cloud stack on 0.0.0.0:${port}...`);

  // 1. Start local broker on 127.0.0.1:4099 first
  loadModule('services/broker-local/src/index.js');
  await new Promise((r) => setTimeout(r, 400));

  // 2. Start all 7 isolated domain microservices on 127.0.0.1:4001..4007
  loadModule('services/simulator-service/src/index.js');
  loadModule('services/application-service/src/index.js');
  loadModule('services/allocation-service/src/index.js');
  loadModule('services/admitcard-service/src/index.js');
  loadModule('services/scoring-service/src/index.js');
  loadModule('services/results-service/src/index.js');
  loadModule('services/notification-service/src/index.js');

  // 3. Start public API Gateway (0.0.0.0:$PORT) serving React+Vite SPA + /api/*
  loadModule('services/api-gateway/src/index.js');

  // 4. Start the 3 async background worker loops
  await new Promise((r) => setTimeout(r, 500));
  loadModule('workers/admitcard-worker/src/index.js');
  loadModule('workers/scoring-worker/src/index.js');
  loadModule('workers/notification-worker/src/index.js');

  // 5. Auto-seed Saptagiri State Recruitment Board demo data in a short-lived child process
  setTimeout(() => {
    const seeder = spawn(process.execPath, [path.join(ROOT, 'dist', 'scripts', 'seed.js')], {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
    });
    seeder.on('exit', (code) => {
      const mb = Math.round(process.memoryUsage().rss / 1024 / 1024);
      console.log(`[start-render] seeder finished (code=${code}); single-process RSS=${mb} MB`);
    });
  }, 2000);
}

main().catch((err) => {
  console.error('[start-render] fatal:', err);
  process.exit(1);
});
