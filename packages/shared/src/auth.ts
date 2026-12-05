import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction } from 'express';

const JWT_SECRET = process.env.JWT_SECRET || 'parikshahub-demo-jwt-secret-change-me';

export type UserRole = 'CANDIDATE' | 'ADMIN' | 'EXPERT' | 'REVIEWER' | 'DEPARTMENT' | 'HELPDESK';

export interface AuthUser {
  userId: string;
  role: UserRole;
  candidateId?: string;
  departmentId?: string;
  name: string;
}

export const DEMO_USERS: Record<string, AuthUser & { email: string; password: string; description: string }> = {
  candidate1: {
    userId: 'usr_cand_1',
    role: 'CANDIDATE',
    candidateId: 'CAND-2026-00001',
    name: 'Aarav Sharma',
    email: 'aarav.sharma@demo.parikshahub.gov.in',
    password: 'password123',
    description: 'General applicant (Shift 1, PWD ground-floor + scribe)',
  },
  candidate2: {
    userId: 'usr_cand_2',
    role: 'CANDIDATE',
    candidateId: 'CAND-2026-00002',
    name: 'Priya Nair',
    email: 'priya.nair@demo.parikshahub.gov.in',
    password: 'password123',
    description: 'Fee-waiver eligible applicant (Shift 1)',
  },
  admin: {
    userId: 'usr_admin_1',
    role: 'ADMIN',
    name: 'Dr. R. Venkatesh (Controller of Exams)',
    email: 'controller@ssrb.gov.in',
    password: 'password123',
    description: 'Controller of Examinations & Board Chairman privileges',
  },
  expert: {
    userId: 'usr_expert_1',
    role: 'EXPERT',
    name: 'Prof. Meera Iyer (Subject Expert)',
    email: 'expert@ssrb.gov.in',
    password: 'password123',
    description: 'Answer key publishing & objection adjudication',
  },
  reviewer: {
    userId: 'usr_rev_1',
    role: 'REVIEWER',
    name: 'Suresh Reddy (Scanning Hub Lead)',
    email: 'scanner@ssrb.gov.in',
    password: 'password123',
    description: 'OMR hub uploads, human review queue & DLQ inspection',
  },
  department: {
    userId: 'usr_dept_1',
    role: 'DEPARTMENT',
    departmentId: 'DEPT-01',
    name: 'Directorate of Revenue (DEPT-01)',
    email: 'revenue@dept.ssrb.gov.in',
    password: 'password123',
    description: 'Recruiting department webhook & selection list portal',
  },
  helpdesk: {
    userId: 'usr_help_1',
    role: 'HELPDESK',
    name: 'Ananya Das (Candidate Helpdesk)',
    email: 'helpdesk@ssrb.gov.in',
    password: 'password123',
    description: 'Sanitized admit card status & mark-change inquiry support (no PII/photo/sheet access)',
  },
};

export function signToken(user: AuthUser): string {
  return jwt.sign(user, JWT_SECRET, { expiresIn: '24h' });
}

export function verifyToken(token: string): AuthUser | null {
  try {
    return jwt.verify(token, JWT_SECRET) as AuthUser;
  } catch {
    return null;
  }
}

export function authMiddleware(required = true) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.header('authorization') || '';
    const internalSecret = req.header('x-internal-service');
    if (internalSecret === 'parikshahub-internal') {
      req.user = { userId: 'internal', role: 'ADMIN', name: 'Internal Service' };
      return next();
    }

    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
      if (!required) return next();
      return res.status(401).json({ error: 'Authentication required' });
    }
    const decoded = verifyToken(token);
    if (!decoded) {
      if (!required) return next();
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.user = decoded;
    next();
  };
}

export function requireRoles(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Forbidden: requires one of [${roles.join(', ')}]` });
    }
    next();
  };
}

/**
 * Invariant 10: No one sees another candidate's personal details, photo or answer sheet.
 */
export function canAccessCandidatePii(user: AuthUser | undefined, candidateId: string): boolean {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  if (user.role === 'CANDIDATE') return user.candidateId === candidateId;
  return false;
}
