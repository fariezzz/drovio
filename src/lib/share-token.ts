import crypto from 'node:crypto';
import { getConfig } from './config';

export type ShareResourceKind = 'job' | 'compress' | 'convert';

declare global {
  // eslint-disable-next-line no-var
  var __drovioEphemeralShareSecret: string | undefined;
}

function getShareSecret(): string {
  const configured = getConfig().shareSecret;
  if (configured) return configured;

  if (!global.__drovioEphemeralShareSecret) {
    global.__drovioEphemeralShareSecret = crypto.randomBytes(32).toString('hex');
  }
  return global.__drovioEphemeralShareSecret;
}

export function createShareToken(kind: ShareResourceKind, resourceId: string): string {
  const hmac = crypto.createHmac('sha256', getShareSecret());
  hmac.update(`${kind}:${resourceId}`);
  return hmac.digest('base64url');
}

export function verifyShareToken(
  kind: ShareResourceKind,
  resourceId: string,
  token: string | null | undefined
): boolean {
  if (!token || typeof token !== 'string' || !resourceId) return false;
  const expected = createShareToken(kind, resourceId);
  const a = Buffer.from(token, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
