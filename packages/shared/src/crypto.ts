import crypto from 'node:crypto';

const QR_SECRET = process.env.QR_SIGNING_SECRET || 'parikshahub-demo-qr-hmac-secret-change-me';
const WEBHOOK_SECRET = process.env.WEBHOOK_SIGNING_SECRET || 'parikshahub-demo-dept-webhook-secret-change-me';

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function hmacSign(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacVerify(payload: string, signature: string, secret: string): boolean {
  if (!/^[0-9a-f]+$/i.test(signature)) return false;
  const expected = hmacSign(payload, secret);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface QrPayload {
  type: 'ADMIT_CARD' | 'SELECTION';
  id: string;
  candidateId: string;
  version: number;
  issuedAt: string;
}

export function signQrToken(payload: QrPayload, secret = QR_SECRET): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSign(encoded, secret);
  return `${encoded}.${sig}`;
}

export function verifyQrToken(token: string, secret = QR_SECRET): { valid: boolean; payload?: QrPayload } {
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [encoded, sig] = parts;
  if (!hmacVerify(encoded, sig, secret)) return { valid: false };
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as QrPayload;
    return { valid: true, payload };
  } catch {
    return { valid: false };
  }
}

export function signDepartmentWebhook(
  body: string,
  timestamp: string,
  deliveryId: string,
  secret = WEBHOOK_SECRET
): string {
  return hmacSign(`${timestamp}.${deliveryId}.${body}`, secret);
}

export function verifyDepartmentWebhook(
  body: string,
  timestamp: string,
  deliveryId: string,
  signature: string,
  secret = WEBHOOK_SECRET
): boolean {
  return hmacVerify(`${timestamp}.${deliveryId}.${body}`, signature, secret);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
