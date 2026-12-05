/**
 * All-in-one self-contained live verification harness:
 * 1. Boots the entire distributed ParikshaHub stack (9 services + 5 worker processes)
 * 2. Runs ALL 18 live scenarios with real fault injection (worker SIGKILL, scoring-service stop, etc.)
 * 3. Runs the multi-stage result-day load test (including scoring-service STOPPED)
 * 4. Cleanly terminates all child processes and exits with code 0 iff everything passed.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT =
  path.basename(path.resolve(__dirname, '..')) === 'dist'
    ? path.resolve(__dirname, '../..')
    : path.resolve(__dirname, '..');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function runScript(scriptRel: string, extraArgs: string[] = []): Promise<number> {
  return new Promise((resolve) => {
    const compiled = path.join(ROOT, 'dist', scriptRel.replace(/\.ts$/, '.js'));
    const spawnArgs = fs.existsSync(compiled)
      ? [compiled, ...extraArgs]
      : [TSX_CLI, path.join(ROOT, scriptRel), ...extraArgs];
    const child = spawn(process.execPath, spawnArgs, {
      cwd: ROOT,
      shell: false,
      stdio: 'inherit',
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function waitForGateway(timeoutMs = 30000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch('http://127.0.0.1:4000/api/health', { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        const data = (await r.json()) as { services?: Record<string, string> };
        const svcs = data.services || {};
        if (
          svcs.application === 'UP' &&
          svcs.allocation === 'UP' &&
          svcs.admitcard === 'UP' &&
          svcs.scoring === 'UP' &&
          svcs.results === 'UP' &&
          svcs.notification === 'UP' &&
          svcs.simulator === 'UP'
        ) {
          return true;
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function main() {
  console.log('[verify-all] Spawning distributed ParikshaHub stack...');
  const supJs = path.join(ROOT, 'dist', 'scripts', 'start-local.js');
  const supArgs = fs.existsSync(supJs) ? [supJs] : [TSX_CLI, path.join(ROOT, 'scripts/start-local.ts')];
  const sup = spawn(process.execPath, supArgs, {
    cwd: ROOT,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  sup.stdout?.on('data', (d: Buffer) => {
    const s = d.toString().trim();
    if (s) console.log(s);
  });
  sup.stderr?.on('data', (d: Buffer) => {
    const s = d.toString().trim();
    if (s && !s.includes('ExperimentalWarning')) console.error(s);
  });

  const cleanup = () => {
    if (process.platform === 'win32' && sup.pid) {
      spawn('taskkill', ['/PID', String(sup.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      sup.kill('SIGTERM');
    }
  };

  try {
    const ready = await waitForGateway(35000);
    if (!ready) {
      throw new Error('Timed out waiting for all 7 microservices to become healthy');
    }
    console.log('[verify-all] All 7 microservices + broker + workers are UP!\n');

    const scenCode = await runScript('scripts/scenario-runner.ts', ['--all', '--seed=20261205']);
    if (scenCode !== 0) {
      throw new Error(`Scenario runner failed with exit code ${scenCode}`);
    }

    const loadCode = await runScript('scripts/load-test.ts');
    if (loadCode !== 0) {
      throw new Error(`Load test failed with exit code ${loadCode}`);
    }

    console.log('\n[verify-all] ALL 18 LIVE SCENARIOS + LOAD TEST PASSED!');
    cleanup();
    setTimeout(() => process.exit(0), 500);
  } catch (err) {
    console.error('[verify-all] FAILED:', err);
    cleanup();
    setTimeout(() => process.exit(1), 500);
  }
}

main();
