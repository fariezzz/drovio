import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { detectFileCategory, executeCompression, getCompressionResult } from '../src/lib/compressor/service.ts';
import { compressImage } from '../src/lib/compressor/image.ts';
import { compressPdf } from '../src/lib/compressor/pdf.ts';
import { compressGeneric } from '../src/lib/compressor/generic.ts';
import { buildVideoCompressionScaleFilter } from '../src/lib/compressor/media.ts';
import { createSessionId } from '../src/lib/private-history-core.mjs';

test('Deteksi Kategori File Produksi (compressor/service.ts)', () => {
  assert.equal(detectFileCategory('foto-liburan.jpg'), 'image');
  assert.equal(detectFileCategory('screenshot.png'), 'image');
  assert.equal(detectFileCategory('banner.webp'), 'image');
  assert.equal(detectFileCategory('laporan-tugas.pdf'), 'pdf');
  assert.equal(detectFileCategory('video_belajar.mp4'), 'video');
  assert.equal(detectFileCategory('rekaman_suara.mp3'), 'audio');
  assert.equal(detectFileCategory('data_keuangan.csv'), 'generic');
  assert.equal(detectFileCategory('dokumen.txt'), 'generic');
});

test('Kompresi Gambar Produksi: Auto-Orientasi EXIF Kamera HP & Flatten Transparansi Putih', async () => {
  // Buat foto mentah 400x200 dengan EXIF Orientation 6 (90° CW -> seharusnya jadi potret 200x400)
  const rotatedSource = await sharp({
    create: {
      width: 400,
      height: 200,
      channels: 3,
      background: { r: 40, g: 120, b: 220 },
    },
  })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 95 })
    .toBuffer();

  const compressed = await compressImage(rotatedSource, 'foto-hp.jpg', {
    level: 'medium',
    format: 'jpeg',
    stripMetadata: true,
  });

  const outMeta = await sharp(compressed.buffer).metadata();
  assert.equal(outMeta.width, 200, 'Lebar pasca-rotasi EXIF harus 200 (potret tegak)');
  assert.equal(outMeta.height, 400, 'Tinggi pasca-rotasi EXIF harus 400 (potret tegak)');

  // Buat PNG transparan penuh -> kompresi ke JPEG harus berlatar putih (#ffffff), bukan hitam
  const transparentPng = await sharp({
    create: {
      width: 40,
      height: 40,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png()
    .toBuffer();

  const flattenedJpg = await compressImage(transparentPng, 'logo.png', {
    level: 'low',
    format: 'jpeg',
  });
  const { data } = await sharp(flattenedJpg.buffer).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 240 && data[1] > 240 && data[2] > 240, 'Piksel transparan harus menjadi putih di JPEG');
});

test('Kompresi & Optimasi Dokumen PDF Produksi (compressor/pdf.ts)', async () => {
  const doc = await PDFDocument.create();
  doc.setTitle('Dokumen Uji Kompresi');
  doc.setAuthor('Penguji Sistem');

  for (let i = 0; i < 3; i++) {
    const page = doc.addPage([600, 800]);
    page.drawText(`Halaman Uji Nomor ${i + 1}`, { x: 50, y: 700 });
  }

  const unoptimizedBytes = Buffer.from(await doc.save());
  const res = await compressPdf(unoptimizedBytes, 'dokumen-uji.pdf', { level: 'medium' });

  assert.ok(res.buffer.length > 0, 'PDF teroptimasi berhasil dibuat');
  assert.equal(res.buffer.subarray(0, 5).toString('utf-8'), '%PDF-');
  assert.equal(res.mimeType, 'application/pdf');
});

test('Kompresi File Generik & Isolasi Sesi pada executeCompression', async () => {
  const originalText = 'Ini adalah teks berulang untuk menguji kompresi file generik. '.repeat(50);
  const originalBuffer = Buffer.from(originalText, 'utf-8');

  const gz = compressGeneric(originalBuffer, 'data.txt');
  assert.ok(gz.buffer.length < originalBuffer.length);
  assert.equal(gz.buffer[0], 0x1f);
  assert.equal(gz.buffer[1], 0x8b);

  const sessionId = createSessionId();
  const result = await executeCompression(
    'catatan.txt',
    { buffer: originalBuffer },
    { fileCategory: 'generic', generic: { archiveFormat: 'gzip' } },
    sessionId
  );

  try {
    assert.equal(result.ownerSessionId, sessionId);
    assert.equal(result.compressedName, 'catatan.txt.gz');
    assert.equal(result.compressedName.startsWith('temp_cmp_'), false);
    assert.ok(getCompressionResult(result.id));
  } finally {
    if (fs.existsSync(result.filePath)) fs.unlinkSync(result.filePath);
  }
});

test('Filter Skala FFmpeg Kompresor Sadar Orientasi Potret/Lanskap & Dimensi Genap', () => {
  const filter720 = buildVideoCompressionScaleFilter('720p');
  assert.ok(filter720.includes('gt(iw\\,ih)'), 'Harus membedakan lanskap vs potret');
  assert.ok(filter720.includes('min(720\\,iw)'), 'Video potret harus dibatasi lebar 720');
  assert.ok(filter720.includes('trunc('), 'Harus memastikan dimensi genap untuk libx264');

  const filterOrig = buildVideoCompressionScaleFilter('original');
  assert.equal(filterOrig, 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
});
