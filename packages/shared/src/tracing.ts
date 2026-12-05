import type { Request, Response, NextFunction } from 'express';
import { newId } from './crypto';

const LOCAL_BROKER_URL = process.env.LOCAL_BROKER_URL || 'http://127.0.0.1:4099';
const BROKER_DRIVER = process.env.BROKER_DRIVER || 'local';

export interface TraceSpan {
  traceId: string;
  correlationId: string;
  service: string;
  operation: string;
  status: 'OK' | 'ERROR';
  timestamp: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      user?: {
        userId: string;
        role: 'CANDIDATE' | 'ADMIN' | 'EXPERT' | 'REVIEWER' | 'DEPARTMENT' | 'HELPDESK';
        candidateId?: string;
        departmentId?: string;
        name: string;
      };
    }
  }
}

export async function recordTrace(span: Omit<TraceSpan, 'traceId' | 'timestamp'>): Promise<void> {
  const fullSpan: TraceSpan = {
    traceId: newId('trc'),
    timestamp: new Date().toISOString(),
    ...span,
  };
  if (BROKER_DRIVER === 'local') {
    try {
      await fetch(`${LOCAL_BROKER_URL}/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(fullSpan),
        signal: AbortSignal.timeout(500),
      });
    } catch {
      // Non-blocking best-effort trace shipping
    }
  }
}

export function correlationMiddleware(serviceName: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.header('x-correlation-id') || newId('cor');
    req.correlationId = incoming;
    res.setHeader('x-correlation-id', incoming);
    const started = Date.now();

    res.on('finish', () => {
      if (req.path === '/health' || req.path === '/traces') return;
      void recordTrace({
        correlationId: incoming,
        service: serviceName,
        operation: `${req.method} ${req.path}`,
        status: res.statusCode >= 500 ? 'ERROR' : 'OK',
        durationMs: Date.now() - started,
        metadata: { statusCode: res.statusCode },
      });
    });

    next();
  };
}
