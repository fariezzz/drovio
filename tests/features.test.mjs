import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import {
  detectConversionCategory,
  isValidConversionTarget,
  executeConversion,
} from '../src/lib/converter/service.ts';
import {
  fitsResolutionCap,
  buildDurationMatchFilter,
  buildVideoFormatSelector,
  estimateOptionSize,
} from '../src/lib/media-service.ts';
import { deletePreviewMedia, getPreviewFilePath } from '../src/lib/preview-service.ts';
import { evaluateYoutubeCookieStatus } from '../src/lib/youtube-cookies.ts';
import { createSessionId } from '../src/lib/private-history-core.mjs';

test('Deteksi Kategori & Whitelist Target Konversi Produksi (termasuk PDF -> document)', () => {
  assert.equal(detectConversionCategory('foto.heic.jpg'), 'image');
  assert.equal(detectConversionCategory('video_iphone.mov'), 'video');
  assert.equal(detectConversionCategory('rekaman.m4a'), 'audio');
  assert.equal(detectConversionCategory('dokumen.pdf'), 'document');
  assert.equal(detectConversionCategory('arsip.bin'), 'other');

  assert.equal(isValidConversionTarget('document', 'pdf'), true);
  assert.equal(isValidConversionTarget('document', 'png'), false);
  assert.equal(isValidConversionTarget('audio', 'mp4'), false);
});

test('Konversi Gambar Potret EXIF ke PDF & Optimasi PDF-ke-PDF via executeConversion', async () => {
  const sessionId = createSessionId();

  // Foto potret dengan EXIF Orientation 6 (raw 400x200 -> potret 200x400)
  const phoneJpg = await sharp({
    create: { width: 400, height: 200, channels: 3, background: { r: 120, g: 80, b: 220 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();

  const imgToPdf = await executeConversion(
    'foto-hp.jpg',
    { buffer: phoneJpg },
    { category: 'image', targetFormat: 'pdf' },
    sessionId
  );

  try {
    assert.equal(imgToPdf.ownerSessionId, sessionId);
    const pdfBytes = fs.readFileSync(imgToPdf.filePath);
    assert.equal(pdfBytes.subarray(0, 5).toString('utf-8'), '%PDF-');
    const loadedPdf = await PDFDocument.load(pdfBytes);
    const { width, height } = loadedPdf.getPage(0).getSize();
    assert.ok(height > width, `Halaman PDF foto potret harus vertikal (got ${width}x${height})`);
  } finally {
    if (fs.existsSync(imgToPdf.filePath)) fs.unlinkSync(imgToPdf.filePath);
  }

  // Uji optimasi dokumen PDF -> PDF
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]).drawText('Tes Konversi PDF', { x: 40, y: 500 });
  const rawPdf = Buffer.from(await doc.save());

  const pdfOpt = await executeConversion(
    'laporan.pdf',
    { buffer: rawPdf },
    { category: 'document', targetFormat: 'pdf' },
    sessionId
  );

  try {
    assert.equal(pdfOpt.convertedName, 'laporan.pdf');
    assert.ok(pdfOpt.convertedSize <= rawPdf.length, 'Optimasi PDF tidak boleh memperbesar berkas');
  } finally {
    if (fs.existsSync(pdfOpt.filePath)) fs.unlinkSync(pdfOpt.filePath);
  }
});

test('Resolusi Video Vertikal 9:16 (Shorts/Reels) vs 4K vs Direct MP4 (Fix Bug Portrait)', () => {
  // Video vertikal 1080p (1080x1920) & 720p (720x1280) HARUS lolos batas masing-masing
  assert.equal(fitsResolutionCap(1080, 1920, 1080), true);
  assert.equal(fitsResolutionCap(720, 1280, 720), true);
  assert.equal(fitsResolutionCap(480, 854, 480), true);

  // Video 4K (lanskap maupun potret) HARUS ditolak untuk batas 1080p
  assert.equal(fitsResolutionCap(3840, 2160, 1080), false);
  assert.equal(fitsResolutionCap(2160, 3840, 1080), false);

  // Direct MP4 tanpa metadata dimensi diizinkan hanya saat allowUnknown=true ('best')
  assert.equal(fitsResolutionCap(undefined, undefined, 1080, true), true);
  assert.equal(fitsResolutionCap(undefined, undefined, 1080, false), false);

  // Selector yt-dlp harus memprioritaskan cabang potret aspect_ratio<1 & fallback <=?1080 pada best
  const bestSel = buildVideoFormatSelector('best');
  assert.ok(bestSel.includes('[aspect_ratio<1][width<=1080]'));
  assert.ok(bestSel.includes('[height<=?1080]'));

  // Regresi 2026-12-06: filter durasi yt-dlp TIDAK boleh mengandung `|`,
  // karena --match-filter tidak punya operator OR; `duration <= 10800 |
  // !duration` dibaca sebagai satu nilai string dan membuat semua unduhan
  // video gagal dengan "'<=' not supported between instances of 'int'
  // and 'str'". Bentuk `<=?` lolos kalau durasi tidak diketahui.
  assert.equal(buildDurationMatchFilter(180), 'duration <=? 10800');
  assert.ok(!buildDurationMatchFilter(180).includes('|'));
  assert.equal(buildDurationMatchFilter(30), 'duration <=? 1800');

  // Estimasi ukuran pada Instagram Reel 1080x1920 harus membaca stream 1080x1920 (bukan jatuh ke stream terkecil)
  const reelInfo = {
    duration: 20,
    formats: [
      { vcodec: 'avc1', acodec: 'mp4a', width: 720, height: 1280, filesize: 2_000_000 },
      { vcodec: 'avc1', acodec: 'mp4a', width: 1080, height: 1920, filesize: 5_000_000 },
    ],
  };
  assert.equal(estimateOptionSize('1080p', 'video', reelInfo), '~4.77 MB');
  assert.equal(estimateOptionSize('720p', 'video', reelInfo), '~1.91 MB');
});

test('Auto-Delete Berkas Preview Media Produksi (preview-service.ts)', () => {
  const testUrl = 'https://example.com/test-preview-delete.mp4';
  const previewPath = getPreviewFilePath(testUrl);

  fs.writeFileSync(previewPath, 'dummy preview video stream data');
  assert.equal(fs.existsSync(previewPath), true);

  const deleted = deletePreviewMedia(testUrl);
  assert.equal(deleted, true);
  assert.equal(fs.existsSync(previewPath), false);
});

test('Status Cookie YouTube Expired Saat Cookie youtube.com Habis Meski google.com Tersisa', () => {
  const now = 2_000_000_000;
  const cookiesText = [
    '# Netscape HTTP Cookie File',
    `.youtube.com\tTRUE\t/\tTRUE\t${now - 100}\tSID\texpired_yt`,
    `.google.com\tTRUE\t/\tTRUE\t${now + 10000}\tNID\tvalid_google`,
  ].join('\n');

  const status = evaluateYoutubeCookieStatus(cookiesText, now);
  assert.equal(status.present, true);
  assert.equal(status.youtubeCount, 0);
  assert.equal(status.googleCount, 1);
  assert.equal(status.expired, true, 'Harus bertanda expired ketika cookie YouTube sudah habis');
});
