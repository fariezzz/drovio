import fs from 'fs';
import path from 'path';

export interface YoutubeCookieStatus {
  present: boolean;
  youtubeCount: number;
  googleCount: number;
  earliestExpiry: number | null;
  expired: boolean;
  totalLines: number;
}

export interface ParsedCookies {
  youtubeLines: string[];
  googleLines: string[];
  droppedExpired: number;
  droppedOtherDomain: number;
}

const MAX_UPLOAD_BYTES = 512 * 1024;

export function getYoutubeCookiesPath(): string {
  return path.join(process.cwd(), 'data', 'youtube-cookies.txt');
}

function isYoutubeDomain(domain: string): boolean {
  const d = domain.replace(/^\./, '').toLowerCase();
  return d === 'youtube.com' || d.endsWith('.youtube.com');
}

function isGoogleDomain(domain: string): boolean {
  const d = domain.replace(/^\./, '').toLowerCase();
  return d === 'google.com' || d.endsWith('.google.com');
}

export function parseNetscapeCookies(text: string, nowSec: number = Math.floor(Date.now() / 1000)): ParsedCookies {
  const youtubeLines: string[] = [];
  const googleLines: string[] = [];
  let droppedExpired = 0;
  let droppedOtherDomain = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#HttpOnly_')) {
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }

    let parts: string[];
    if (line.includes('\t')) {
      const tabParts = line.split('\t');
      if (tabParts.length < 7) continue;
      parts = [...tabParts.slice(0, 6), tabParts.slice(6).join('\t')];
    } else {
      const wsParts = line.split(/\s+/);
      if (wsParts.length < 7) continue;
      parts = [...wsParts.slice(0, 6), wsParts.slice(6).join(' ')];
    }

    const domain = parts[0];
    const expiry = parseInt(parts[4], 10);
    if (!Number.isNaN(expiry) && expiry !== 0 && expiry <= nowSec) {
      droppedExpired++;
      continue;
    }

    const normalized = parts.join('\t');
    if (isYoutubeDomain(domain)) {
      youtubeLines.push(normalized);
    } else if (isGoogleDomain(domain)) {
      googleLines.push(normalized);
    } else {
      droppedOtherDomain++;
    }
  }

  return { youtubeLines, googleLines, droppedExpired, droppedOtherDomain };
}

export function evaluateYoutubeCookieStatus(content: string, nowSec?: number): YoutubeCookieStatus {
  const parsed = parseNetscapeCookies(content, nowSec);
  const total = parsed.youtubeLines.length + parsed.googleLines.length;

  // Jika tidak ada satupun cookie youtube.com yang masih berlaku (meski google.com masih ada),
  // tandai sebagai expired agar UI tidak menampilkan status palsu "Aktif".
  if (parsed.youtubeLines.length === 0) {
    return {
      present: true,
      youtubeCount: 0,
      googleCount: parsed.googleLines.length,
      earliestExpiry: null,
      expired: true,
      totalLines: total,
    };
  }

  let earliest: number | null = null;
  for (const line of [...parsed.youtubeLines, ...parsed.googleLines]) {
    const expiry = parseInt(line.split('\t')[4], 10);
    if (!Number.isNaN(expiry) && expiry !== 0) {
      earliest = earliest === null ? expiry : Math.min(earliest, expiry);
    }
  }

  return {
    present: true,
    youtubeCount: parsed.youtubeLines.length,
    googleCount: parsed.googleLines.length,
    earliestExpiry: earliest,
    expired: false,
    totalLines: total,
  };
}

export function getYoutubeCookieStatus(): YoutubeCookieStatus {
  const filePath = getYoutubeCookiesPath();
  const empty: YoutubeCookieStatus = {
    present: false,
    youtubeCount: 0,
    googleCount: 0,
    earliestExpiry: null,
    expired: false,
    totalLines: 0,
  };
  if (!fs.existsSync(filePath)) return empty;
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return empty;
  }
  return evaluateYoutubeCookieStatus(content);
}

export function hasValidYoutubeCookies(): boolean {
  const status = getYoutubeCookieStatus();
  return status.present && !status.expired && status.youtubeCount > 0;
}

export function getYoutubeCookiesArgs(): string[] {
  if (!hasValidYoutubeCookies()) return [];
  return ['--cookies', getYoutubeCookiesPath()];
}

export function saveYoutubeCookies(
  rawText: string
): { status: YoutubeCookieStatus; droppedExpired: number; droppedOtherDomain: number } {
  if (Buffer.byteLength(rawText, 'utf-8') > MAX_UPLOAD_BYTES) {
    throw new Error('File cookie terlalu besar (maksimal 512 KB). Ekspor ulang hanya untuk youtube.com.');
  }
  const parsed = parseNetscapeCookies(rawText);
  if (parsed.youtubeLines.length === 0) {
    throw new Error(
      'Tidak ditemukan cookie youtube.com yang masih berlaku di file ini. ' +
        'Pastikan kamu login YouTube di browser, lalu ekspor dari youtube.com (bukan dari situs lain).'
    );
  }
  const dir = path.dirname(getYoutubeCookiesPath());
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}

  const content =
    '# Netscape HTTP Cookie File\n' +
    [...parsed.youtubeLines, ...parsed.googleLines].join('\n') +
    '\n';

  const tmpPath = getYoutubeCookiesPath() + '.tmp';
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, getYoutubeCookiesPath());

  return {
    status: getYoutubeCookieStatus(),
    droppedExpired: parsed.droppedExpired,
    droppedOtherDomain: parsed.droppedOtherDomain,
  };
}

export function deleteYoutubeCookies(): boolean {
  const filePath = getYoutubeCookiesPath();
  if (!fs.existsSync(filePath)) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}
