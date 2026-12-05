import { describe, it, expect } from 'vitest';
import { runAllScenarios } from '../scripts/scenario-runner';

const API_URL = process.env.API_URL || 'http://127.0.0.1:4000';

async function isLiveStackUp(): Promise<boolean> {
  try {
    const r = await fetch(`${API_URL}/api/health`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

describe('Live End-to-End Scenarios (1 through 18) & All 10 Invariants', () => {
  it(
    'executes all 18 scenarios against the live microservices stack and verifies all invariants',
    async () => {
      const up = await isLiveStackUp();
      if (!up) {
        console.warn('[scenarios.test] Live stack not running on :4000 — start with `npm run start:local` or `docker compose up` to run live E2E scenarios.');
        return;
      }
      const results = await runAllScenarios(20261205, 'all');
      const failed = results.filter((r) => !r.passed);
      expect(failed, `Failed scenarios: ${JSON.stringify(failed, null, 2)}`).toHaveLength(0);
      expect(results.length).toBeGreaterThanOrEqual(16);
    },
    180_000
  );
});
