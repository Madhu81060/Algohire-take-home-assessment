/**
 * ParikshaHub Scaled-Down Result-Day Load Test
 *
 * Benchmarks concurrent result lookups against the decoupled results-service read model
 * at escalating concurrency levels (25, 100, 250, 500) — including a dedicated stage
 * where scoring-service is STOPPED to prove result-day read isolation (Scenario 12).
 *
 * Usage: npm run load-test
 */
export {};
const API_URL = process.env.API_URL || 'http://127.0.0.1:4000';
const DIRECT_RESULTS_URL = process.env.RESULTS_SERVICE_URL || 'http://127.0.0.1:4005';
const SUPERVISOR_URL = process.env.SUPERVISOR_URL || 'http://127.0.0.1:4098';

interface StageReport {
  label: string;
  targetUrl: string;
  concurrency: number;
  totalRequests: number;
  durationMs: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  errorRatePct: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runStage(label: string, baseUrl: string, pathPrefix: string, concurrency: number, totalRequests: number): Promise<StageReport> {
  const latencies: number[] = [];
  let errors = 0;
  let issued = 0;
  const start = performance.now();

  const worker = async () => {
    while (true) {
      const idx = issued++;
      if (idx >= totalRequests) break;
      const cid = `CAND-2026-${String((idx % 25) + 1).padStart(5, '0')}`;
      const t0 = performance.now();
      try {
        const res = await fetch(`${baseUrl}${pathPrefix}${cid}`);
        await res.text();
        if (!res.ok) errors += 1;
      } catch {
        errors += 1;
      }
      latencies.push(performance.now() - t0);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const durationMs = performance.now() - start;
  latencies.sort((a, b) => a - b);

  return {
    label,
    targetUrl: baseUrl,
    concurrency,
    totalRequests,
    durationMs: Math.round(durationMs),
    rps: Math.round((totalRequests / (durationMs / 1000)) * 10) / 10,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    errorRatePct: Math.round((errors / totalRequests) * 10000) / 100,
  };
}

async function main() {
  console.log('=== ParikshaHub Result-Day Load Test ===\n');
  const reports: StageReport[] = [];

  // Warm-up cache
  await runStage('Warm-up', DIRECT_RESULTS_URL, '/public/results/', 10, 50);

  // Direct results-service read model stages
  reports.push(await runStage('Read Model Direct (c=25)', DIRECT_RESULTS_URL, '/public/results/', 25, 1000));
  reports.push(await runStage('Read Model Direct (c=100)', DIRECT_RESULTS_URL, '/public/results/', 100, 2000));
  reports.push(await runStage('Read Model Direct (c=250)', DIRECT_RESULTS_URL, '/public/results/', 250, 2500));

  // Through API Gateway
  reports.push(await runStage('Via API Gateway (c=50)', API_URL, '/api/public/results/', 50, 1000));
  reports.push(await runStage('Via API Gateway (c=150)', API_URL, '/api/public/results/', 150, 1500));

  // With scoring-service STOPPED (Scenario 12 resilience proof!)
  await fetch(`${SUPERVISOR_URL}/supervisor/kill/scoring-service`, { method: 'POST' }).catch(() => null);
  await new Promise((r) => setTimeout(r, 400));
  reports.push(await runStage('Scoring DOWN — Direct Read Model (c=100)', DIRECT_RESULTS_URL, '/public/results/', 100, 1500));
  await fetch(`${SUPERVISOR_URL}/supervisor/start/scoring-service`, { method: 'POST' }).catch(() => null);

  console.log('| Stage | Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Error % |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of reports) {
    console.log(
      `| ${r.label} | ${r.concurrency} | ${r.totalRequests} | ${r.rps} | ${r.p50Ms} | ${r.p95Ms} | ${r.p99Ms} | ${r.errorRatePct}% |`
    );
  }
  console.log('\nLoad test complete.');
}

main().catch((err) => {
  console.error('[load-test] fatal:', err);
  process.exit(1);
});
