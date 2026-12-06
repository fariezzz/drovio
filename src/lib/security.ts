import fs from 'fs';
import path from 'path';
import net from 'node:net';
import dns from 'node:dns/promises';
import type { PlatformType } from './types';

// Daftar blokir alamat IP privat, loopback, link-local, CGNAT, multicast, broadcast, dan unspecified.
// Catatan: 198.18.0.0/15 (benchmarking) sengaja tidak diblokir untuk kompatibilitas
// lingkungan dengan egress proxy yang meresolve domain publik ke rentang tersebut.
const PRIVATE_IP_BLOCKLIST = new net.BlockList();
PRIVATE_IP_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');

PRIVATE_IP_BLOCKLIST.addAddress('::', 'ipv6');
PRIVATE_IP_BLOCKLIST.addAddress('::1', 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');

// Urai string IPv6 menjadi 8 grup 16-bit untuk mengekstrak IPv4 yang disematkan
// (mis. ::ffff:7f00:1, ::ffff:127.0.0.1, ::7f00:1, atau 6to4 2002:7f00:1::).
function expandIpv6ToGroups(raw: string): number[] | null {
  const ip = raw.split('%')[0].toLowerCase();
  // Konversi bentuk dotted-quad di ujung (mis. ::ffff:192.168.1.1) menjadi 2 grup hex
  const v4TailMatch = ip.match(/^(.*):(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  let normalized = ip;
  if (v4TailMatch) {
    const [, prefix, a, b, c, d] = v4TailMatch;
    const octets = [Number(a), Number(b), Number(c), Number(d)];
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${prefix}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;

  const fullParts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (fullParts.length !== 8) return null;

  const groups: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4(ipv6: string): string | null {
  const groups = expandIpv6ToGroups(ipv6);
  if (!groups) return null;

  // IPv4-mapped IPv6: ::ffff:a.b.c.d / ::ffff:xxxx:yyyy
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return groupsToIpv4(groups[6], groups[7]);
  }

  // IPv4-compatible IPv6 (deprecated): ::a.b.c.d (kecuali :: dan ::1)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    (groups[6] !== 0 || groups[7] > 1)
  ) {
    return groupsToIpv4(groups[6], groups[7]);
  }

  // 6to4: 2002:aabb:ccdd::/48
  if (groups[0] === 0x2002) {
    return groupsToIpv4(groups[1], groups[2]);
  }

  return null;
}

// Cek apakah sebuah IP termasuk privat/loopback/link-local/CGNAT/unspecified/multicast.
export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean) return true;

  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    return PRIVATE_IP_BLOCKLIST.check(clean, 'ipv4');
  }

  if (ipVersion === 6) {
    if (PRIVATE_IP_BLOCKLIST.check(clean, 'ipv6')) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4(clean);
    if (embeddedV4) {
      return PRIVATE_IP_BLOCKLIST.check(embeddedV4, 'ipv4');
    }
    return false;
  }

  return false;
}

// SSRF via DNS: periksa SEMUA hasil lookup hostname; satu saja alamat privat = ditolak (fail closed).
export async function checkHostResolvesPublic(hostname: string): Promise<{ ok: boolean; error?: string }> {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, error: 'Hostname tidak valid.' };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      return { ok: false, error: 'Alamat IP privat/internal ditolak demi keamanan.' };
    }
    return { ok: true };
  }

  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs || addrs.length === 0) {
      return { ok: false, error: 'Domain tidak dapat di-resolve ke alamat IP publik.' };
    }
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        return { ok: false, error: 'Domain me-resolve ke alamat jaringan privat/internal dan ditolak demi keamanan.' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Domain tidak dapat di-resolve ke alamat IP publik.' };
  }
}

// Validasi URL dan proteksi SSRF / akses jaringan lokal
export function validateAndSanitizeUrl(inputUrl: string): { valid: boolean; url?: string; error?: string } {
  if (!inputUrl || typeof inputUrl !== 'string') {
    return { valid: false, error: 'URL tidak boleh kosong.' };
  }

  const trimmed = inputUrl.trim();
  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Format URL tidak valid. Pastikan menyertakan http:// atau https://.' };
  }

  // Hanya perbolehkan protokol HTTP dan HTTPS
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Hanya protokol HTTP dan HTTPS publik yang didukung.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, '');

  // Blokir localhost, domain internal, dan alamat unspecified IPv4/IPv6
  if (
    bareHost === 'localhost' ||
    bareHost.endsWith('.localhost') ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal') ||
    bareHost === '0.0.0.0' ||
    bareHost === '::' ||
    bareHost === '::1'
  ) {
    return { valid: false, error: 'Akses ke alamat internal atau localhost ditolak demi keamanan.' };
  }

  // Cek IP literal (IPv4 maupun IPv6 termasuk IPv4-mapped hex seperti [::ffff:7f00:1])
  if (net.isIP(bareHost)) {
    if (isPrivateIp(bareHost)) {
      return { valid: false, error: 'Akses ke alamat jaringan lokal/privat ditolak demi keamanan.' };
    }
  }

  return { valid: true, url: parsed.toString() };
}

// Identifikasi platform asal berdasarkan hostname URL
export function detectPlatform(urlStr: string): { platform: PlatformType; platformName: string } {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      return { platform: 'youtube', platformName: 'YouTube' };
    }
    if (host.includes('tiktok.com')) {
      return { platform: 'tiktok', platformName: 'TikTok' };
    }
    if (host.includes('instagram.com')) {
      return { platform: 'instagram', platformName: 'Instagram' };
    }
    if (host.includes('twitter.com') || host.includes('x.com')) {
      return { platform: 'twitter', platformName: 'X (Twitter)' };
    }
    if (host.includes('facebook.com') || host.includes('fb.watch') || host.includes('fb.com')) {
      return { platform: 'facebook', platformName: 'Facebook' };
    }
    if (host.includes('reddit.com') || host.includes('redd.it')) {
      return { platform: 'reddit', platformName: 'Reddit' };
    }
    if (host.includes('pinterest.com') || host.includes('pin.it')) {
      return { platform: 'pinterest', platformName: 'Pinterest' };
    }
    if (host.includes('soundcloud.com')) {
      return { platform: 'soundcloud', platformName: 'SoundCloud' };
    }

    return { platform: 'generic', platformName: 'Web Media' };
  } catch {
    return { platform: 'generic', platformName: 'Web Media' };
  }
}

// Validasi parameter trim dan subtitle untuk mencegah argumen tak terduga ke yt-dlp
export function isValidTrimTimestamp(value: string): boolean {
  return /^\d{1,3}:\d{2}(:\d{2})?(\.\d{1,3})?$/.test(value.trim());
}

export function isValidSubtitleLang(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,32}$/.test(value.trim());
}

const VALID_VIDEO_QUALITIES = new Set(['best', '1080p', '720p', '480p']);
const VALID_AUDIO_QUALITIES = new Set(['mp3-best', 'mp3-256', 'mp3-192', 'mp3-128']);

export function isValidQualityId(type: 'video' | 'audio', qualityId: string): boolean {
  return type === 'video' ? VALID_VIDEO_QUALITIES.has(qualityId) : VALID_AUDIO_QUALITIES.has(qualityId);
}

// Potong berdasarkan byte UTF-8 agar aman di Linux, Windows, dan filesystem jaringan.
function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let byteLength = 0;

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (byteLength + characterBytes > maxBytes) break;
    result += character;
    byteLength += characterBytes;
  }

  return result;
}

const RESERVED_WINDOWS_DEVICE = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])$/i;

// Sanitasi nama file agar aman di Windows dan sistem operasi lain.
// Batas 120 byte menyisakan ruang untuk suffix job ID, ekstensi, dan .part.
export function sanitizeWindowsFilename(rawName: string, fallback: string = 'media-download'): string {
  if (!rawName || typeof rawName !== 'string') {
    return fallback;
  }

  // 1. Hapus karakter terlarang di Windows: < > : " / \ | ? * dan karakter kontrol
  let safe = rawName
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '')
    .trim();

  // 2. Hapus titik dan spasi berulang di akhir
  safe = safe.replace(/[. ]+$/, '');
  if (!safe) return fallback;

  // 3. Pisahkan ekstensi hanya jika ada nama dasar sebelum titik ekstensi
  const extensionMatch = safe.match(/(\.[A-Za-z0-9]{1,8})$/);
  let ext = '';
  let nameWithoutExt = safe;
  if (extensionMatch && safe.length > extensionMatch[1].length) {
    ext = extensionMatch[1];
    nameWithoutExt = safe.slice(0, -ext.length);
  } else if (extensionMatch && safe.length === extensionMatch[1].length) {
    // Nama seperti ".mp4" tanpa nama dasar -> gunakan fallback sebagai nama dasar
    ext = extensionMatch[1];
    nameWithoutExt = fallback;
  }

  // Bersihkan spasi/titik di ujung nama dasar sebelum pengecekan reserved device
  nameWithoutExt = nameWithoutExt.replace(/[. ]+$/, '').trim();
  if (!nameWithoutExt) {
    nameWithoutExt = fallback;
  }

  // 4. Cek nama reserved device Windows (termasuk spasi sebelum titik seperti "CON .mp4")
  const firstSegment = nameWithoutExt.split('.')[0]?.trim() || '';
  if (RESERVED_WINDOWS_DEVICE.test(firstSegment)) {
    nameWithoutExt = `file_${nameWithoutExt}`;
  }

  // 5. Batasi berdasarkan byte UTF-8, lalu bersihkan lagi titik/spasi akhir yang mungkin muncul pasca-pemotongan
  const extBytes = Buffer.byteLength(ext, 'utf8');
  let truncatedBase = truncateUtf8(nameWithoutExt, Math.max(1, 120 - extBytes));
  truncatedBase = truncatedBase.replace(/[. ]+$/, '').trim();
  if (!truncatedBase) {
    truncatedBase = fallback;
  }

  // Pastikan pasca-pemotongan pun tidak menjadi nama device terlarang
  const postSegment = truncatedBase.split('.')[0]?.trim() || '';
  if (RESERVED_WINDOWS_DEVICE.test(postSegment)) {
    truncatedBase = `file_${truncatedBase}`;
  }

  return `${truncatedBase}${ext}`;
}

// Verifikasi keamanan path: memastikan target path berada ketat di dalam direktori dasar
export function isPathInside(parentDir: string, targetPath: string): boolean {
  try {
    const resolvedParent = fs.existsSync(parentDir)
      ? fs.realpathSync(parentDir)
      : path.resolve(parentDir);

    let resolvedTarget: string;
    if (fs.existsSync(targetPath)) {
      resolvedTarget = fs.realpathSync(targetPath);
    } else {
      const targetParent = path.dirname(targetPath);
      const base = path.basename(targetPath);
      resolvedTarget = fs.existsSync(targetParent)
        ? path.join(fs.realpathSync(targetParent), base)
        : path.resolve(targetPath);
    }

    const isWin = process.platform === 'win32';
    const normParent = isWin ? resolvedParent.toLowerCase() : resolvedParent;
    const normTarget = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;
    const relative = path.relative(normParent, normTarget);

    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}
