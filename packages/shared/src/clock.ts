import Redis from 'ioredis';

const CLOCK_KEY = 'pariksha:virtual_clock_iso';
const BROKER_DRIVER = process.env.BROKER_DRIVER || 'local';
const LOCAL_BROKER_URL = process.env.LOCAL_BROKER_URL || 'http://127.0.0.1:4099';

let redisClient: Redis | null = null;
let localOverrideIso: string | null = null;

function getRedis(): Redis | null {
  if (BROKER_DRIVER !== 'redis') return null;
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
    });
  }
  return redisClient;
}

/**
 * Returns the current system time as a Date, respecting the distributed Virtual Clock.
 * This allows testing exact publication minutes and deadlines without wall-clock waiting.
 */
export async function getVirtualNow(): Promise<Date> {
  if (BROKER_DRIVER === 'redis') {
    try {
      const r = getRedis();
      if (r) {
        const val = await r.get(CLOCK_KEY);
        if (val) return new Date(val);
      }
    } catch {
      // Fallback to local override or wall clock
    }
  } else if (process.env.CLOCK_MODE !== 'in-process') {
    try {
      const res = await fetch(`${LOCAL_BROKER_URL}/clock`, { signal: AbortSignal.timeout(800) });
      if (res.ok) {
        const data = (await res.json()) as { now: string; virtual: boolean };
        if (data.virtual && data.now) return new Date(data.now);
      }
    } catch {
      // Fallback
    }
  }
  if (localOverrideIso) return new Date(localOverrideIso);
  return new Date();
}

export async function setVirtualNow(isoString: string | null): Promise<string> {
  localOverrideIso = isoString;
  if (BROKER_DRIVER === 'redis') {
    const r = getRedis();
    if (r) {
      if (isoString) await r.set(CLOCK_KEY, isoString);
      else await r.del(CLOCK_KEY);
    }
  } else if (process.env.CLOCK_MODE !== 'in-process') {
    try {
      await fetch(`${LOCAL_BROKER_URL}/clock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ now: isoString }),
      });
    } catch {
      // Ignore if broker not running
    }
  }
  return isoString || new Date().toISOString();
}

export async function advanceVirtualTime(ms: number): Promise<string> {
  const current = await getVirtualNow();
  const next = new Date(current.getTime() + ms).toISOString();
  return setVirtualNow(next);
}
