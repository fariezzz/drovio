import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import { getConfig } from './config';

export interface AdminAccessInput {
  hostHeader: string | null;
  cfConnectingIp: string | null;
  cfRay: string | null;
  xForwardedFor: string | null;
  xRealIp: string | null;
  forwarded: string | null;
  authorization: string | null;
  adminSecretHeader: string | null;
  configuredSecret: string;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    ip === '::ffff:7f00:1'
  );
}

function isLoopbackHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return false;
    return isLoopbackIpAddress(trimmed.slice(1, end));
  }
  const hostname = trimmed.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

export function checkAdminAccess(input: AdminAccessInput): boolean {
  // 1. Jika ADMIN_SECRET disetel di environment, terima request dengan header rahasia yang cocok.
  if (input.configuredSecret) {
    const bearer = input.authorization?.startsWith('Bearer ')
      ? input.authorization.slice('Bearer '.length).trim()
      : '';
    const candidate = input.adminSecretHeader?.trim() || bearer;
    if (candidate && timingSafeEqualString(candidate, input.configuredSecret)) {
      return true;
    }
    return false;
  }

  // 2. Tanpa ADMIN_SECRET (mode zero-config lokal):
  // Tolak setiap permintaan yang melewati Cloudflare Tunnel / reverse proxy eksternal
  // meskipun Host header ditulis ulang ke 127.0.0.1:48888.
  if (input.cfConnectingIp || input.cfRay || input.forwarded) {
    return false;
  }

  // Next.js 16 internal server menyisipkan x-forwarded-for dari remoteAddress socket
  // (mis. '127.0.0.1' atau '::1' untuk koneksi lokal). Tolak jika ada IP non-loopback.
  if (input.xRealIp && !isLoopbackIpAddress(input.xRealIp)) {
    return false;
  }

  if (input.xForwardedFor) {
    const hops = input.xForwardedFor
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.length === 0 || hops.some((ip) => !isLoopbackIpAddress(ip))) {
      return false;
    }
  }

  return isLoopbackHost(input.hostHeader);
}

export function isAdminRequest(req: NextRequest): boolean {
  const config = getConfig();
  return checkAdminAccess({
    hostHeader: req.headers.get('host'),
    cfConnectingIp: req.headers.get('cf-connecting-ip'),
    cfRay: req.headers.get('cf-ray'),
    xForwardedFor: req.headers.get('x-forwarded-for'),
    xRealIp: req.headers.get('x-real-ip'),
    forwarded: req.headers.get('forwarded'),
    authorization: req.headers.get('authorization'),
    adminSecretHeader: req.headers.get('x-admin-secret'),
    configuredSecret: config.adminSecret,
  });
}
