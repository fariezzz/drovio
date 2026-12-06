import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  validateAndSanitizeUrl,
  isPrivateIp,
  detectPlatform,
  sanitizeWindowsFilename,
  isPathInside,
  isValidTrimTimestamp,
  isValidSubtitleLang,
  isValidQualityId,
} from '../src/lib/security.ts';
import { checkAdminAccess } from '../src/lib/admin-access.ts';
import { parseEnvInt } from '../src/lib/config.ts';

test('Validasi URL Publik', () => {
  const result = validateAndSanitizeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(result.valid, true);
  assert.equal(result.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('Tolak URL Non-HTTP/HTTPS (file://, javascript:)', () => {
  assert.equal(validateAndSanitizeUrl('file:///etc/passwd').valid, false);
  assert.equal(validateAndSanitizeUrl('javascript:alert(1)').valid, false);
});

test('Tolak Localhost, Loopback, Unspecified IPv6 [::], & IPv4-Mapped IPv6 Hex (Anti-SSRF)', () => {
  assert.equal(validateAndSanitizeUrl('http://localhost:3000/secret').valid, false);
  assert.equal(validateAndSanitizeUrl('http://127.0.0.1:8080').valid, false);
  assert.equal(validateAndSanitizeUrl('http://127.1.2.3').valid, false);
  assert.equal(validateAndSanitizeUrl('http://[::]:48888/').valid, false);
  assert.equal(validateAndSanitizeUrl('http://[::1]:48888/').valid, false);
  assert.equal(validateAndSanitizeUrl('http://[::ffff:127.0.0.1]/').valid, false);
  assert.equal(validateAndSanitizeUrl('http://[::ffff:7f00:1]/').valid, false);
  assert.equal(validateAndSanitizeUrl('http://[::ffff:c0a8:101]/').valid, false);
  assert.equal(validateAndSanitizeUrl('http://2130706433/').valid, false);
});

test('Tolak Jaringan Privat RFC 1918, Link-Local, CGNAT, Multicast & Terima IP Publik', () => {
  assert.equal(validateAndSanitizeUrl('http://192.168.1.1/admin').valid, false);
  assert.equal(validateAndSanitizeUrl('http://10.0.0.5/api').valid, false);
  assert.equal(validateAndSanitizeUrl('http://172.20.0.1').valid, false);
  assert.equal(validateAndSanitizeUrl('http://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validateAndSanitizeUrl('http://100.64.0.1/').valid, false);

  assert.equal(isPrivateIp('::'), true);
  assert.equal(isPrivateIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateIp('2002:7f00:0001::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
});

test('Deteksi Platform Asal URL', () => {
  assert.equal(detectPlatform('https://youtu.be/xyz').platform, 'youtube');
  assert.equal(detectPlatform('https://www.tiktok.com/@user/video/123').platform, 'tiktok');
  assert.equal(detectPlatform('https://instagram.com/reel/abc').platform, 'instagram');
  assert.equal(detectPlatform('https://x.com/user/status/123').platform, 'twitter');
  assert.equal(detectPlatform('https://www.facebook.com/reel/123').platform, 'facebook');
  assert.equal(detectPlatform('https://www.reddit.com/r/videos/comments/xyz').platform, 'reddit');
  assert.equal(detectPlatform('https://soundcloud.com/artist/track').platform, 'soundcloud');
  assert.equal(detectPlatform('https://example.com/video.mp4').platform, 'generic');
});

test('Sanitasi Nama File Windows (Karakter Terlarang, Reserved Device dengan Spasi, & UTF-8 Trailing)', () => {
  const sanitizedChars = sanitizeWindowsFilename('Video <Keren> : "Part 1" / 2 | ? *');
  for (const ch of ['<', '>', ':', '"', '/', '|', '?', '*']) {
    assert.equal(sanitizedChars.includes(ch), false);
  }

  // Reserved Windows device names termasuk dengan spasi sebelum titik
  assert.equal(sanitizeWindowsFilename('CON.mp4').startsWith('file_'), true);
  assert.equal(sanitizeWindowsFilename('CON .mp4').startsWith('file_'), true);
  assert.equal(sanitizeWindowsFilename('NUL.mp3').startsWith('file_'), true);
  assert.equal(sanitizeWindowsFilename('prn.mp4').startsWith('file_'), true);
  assert.equal(sanitizeWindowsFilename('.mp4'), 'media-download.mp4');

  // Pemotongan UTF-8 tidak boleh meninggalkan spasi atau titik di akhir nama berkas
  const trailingAfterCut = sanitizeWindowsFilename(`${'A'.repeat(118)} . ${'B'.repeat(20)}`);
  assert.ok(Buffer.byteLength(trailingAfterCut, 'utf8') <= 120);
  assert.equal(/[. ]$/.test(trailingAfterCut), false);

  const longUnicodeTitle = sanitizeWindowsFilename(
    '6.5K views · 513 reactions Talulah and Ch’en🥰 Bgm Photograph by Ed Sheeran 歌詞翻譯來源：【本文原創於：Music-Cool 音樂庫 (music-cool.tw)】 原文連結：httpswww.htmlm=1 #arkn'
  );
  assert.ok(Buffer.byteLength(longUnicodeTitle, 'utf8') <= 120);
  assert.equal(longUnicodeTitle.includes('\uFFFD'), false);
});

test('Keamanan isPathInside & Validator Parameter yt-dlp', () => {
  const parent = path.resolve('downloads');
  assert.equal(isPathInside(parent, path.join(parent, 'sample.mp4')), true);
  assert.equal(isPathInside(parent, parent), false);
  assert.equal(isPathInside(parent, path.join(parent, '..', 'package.json')), false);

  assert.equal(isValidTrimTimestamp('00:09.8'), true);
  assert.equal(isValidTrimTimestamp('01:15:30.5'), true);
  assert.equal(isValidTrimTimestamp('--exec=calc'), false);

  assert.equal(isValidSubtitleLang('id'), true);
  assert.equal(isValidSubtitleLang('en-US'), true);
  assert.equal(isValidSubtitleLang('en;rm -rf /'), false);

  assert.equal(isValidQualityId('video', '1080p'), true);
  assert.equal(isValidQualityId('video', 'mp3-best'), false);
  assert.equal(isValidQualityId('audio', 'mp3-192'), true);
});

test('Proteksi Admin Access (Loopback PC vs Cloudflare Tunnel, LAN, & ADMIN_SECRET)', () => {
  // PC lokal langsung (termasuk x-forwarded-for loopback bawaan Next.js 16) -> diizinkan
  assert.equal(
    checkAdminAccess({
      hostHeader: '127.0.0.1:48888',
      cfConnectingIp: null,
      cfRay: null,
      xForwardedFor: '127.0.0.1',
      xRealIp: null,
      forwarded: null,
      authorization: null,
      adminSecretHeader: null,
      configuredSecret: '',
    }),
    true
  );

  // Perangkat LAN yang mencoba memalsukan Host 127.0.0.1 -> DITOLAK karena x-forwarded-for LAN
  assert.equal(
    checkAdminAccess({
      hostHeader: '127.0.0.1:48888',
      cfConnectingIp: null,
      cfRay: null,
      xForwardedFor: '192.168.1.25',
      xRealIp: null,
      forwarded: null,
      authorization: null,
      adminSecretHeader: null,
      configuredSecret: '',
    }),
    false
  );

  // Cloudflare Tunnel dengan Host Header ditulis ulang ke 127.0.0.1:48888 -> DITOLAK
  assert.equal(
    checkAdminAccess({
      hostHeader: '127.0.0.1:48888',
      cfConnectingIp: '203.0.113.45',
      cfRay: '8a1b2c3d4e5f',
      xForwardedFor: '203.0.113.45',
      xRealIp: null,
      forwarded: null,
      authorization: null,
      adminSecretHeader: null,
      configuredSecret: '',
    }),
    false
  );

  // Akses jarak jauh dengan ADMIN_SECRET yang cocok -> diizinkan
  assert.equal(
    checkAdminAccess({
      hostHeader: 'drovio.example.com',
      cfConnectingIp: '203.0.113.45',
      cfRay: '8a1b2c3d4e5f',
      xForwardedFor: '203.0.113.45',
      xRealIp: null,
      forwarded: null,
      authorization: 'Bearer rahasia-super-kuat',
      adminSecretHeader: null,
      configuredSecret: 'rahasia-super-kuat',
    }),
    true
  );
});

test('Parsing Variabel Lingkungan parseEnvInt Menghormati Nilai 0 (Fix Bug Falsy-Zero)', () => {
  assert.equal(parseEnvInt('0', 180, 0), 0);
  assert.equal(parseEnvInt('0', 60, 0), 0);
  assert.equal(parseEnvInt(undefined, 180, 0), 180);
  assert.equal(parseEnvInt('', 60, 0), 60);
  assert.equal(parseEnvInt('abc', 60, 0), 60);
  assert.equal(parseEnvInt('0', 1, 1), 1);
});
