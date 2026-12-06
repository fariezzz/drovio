import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { getConfig } from '../config';
import { getMediaTranscodeLimiter } from '../concurrency';
import { compressPdf } from '../compressor/pdf';
import { sanitizeWindowsFilename, isPathInside } from '../security';
import { formatBytes } from '../media-service';
import { createShareToken } from '../share-token';
import type {
  ConversionCategory,
  ConversionOptions,
  ConversionResult,
  PublicConversionResult,
} from './types';

const FFMPEG_TIMEOUT_MS = 15 * 60 * 1000;

declare global {
  // eslint-disable-next-line no-var
  var __convertedResultsInstance: Map<string, ConversionResult> | undefined;
}

function getConvertedMap(): Map<string, ConversionResult> {
  if (!global.__convertedResultsInstance) {
    global.__convertedResultsInstance = new Map<string, ConversionResult>();
  }
  return global.__convertedResultsInstance;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
};

export function toPublicConversionResult(result: ConversionResult): PublicConversionResult {
  const { filePath: _filePath, ownerSessionId: _ownerSessionId, ...publicRes } = result;
  return {
    ...publicRes,
    shareToken: createShareToken('convert', result.id),
  };
}

export const CONVERSION_TARGETS: Record<ConversionCategory, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'pdf'],
  video: ['mp4', 'webm', 'mkv', 'gif', 'mp3'],
  audio: ['mp3', 'wav', 'm4a', 'ogg', 'flac'],
  document: ['pdf'],
  other: ['mp4'],
};

export function isValidConversionTarget(category: ConversionCategory, targetFormat: string): boolean {
  return (CONVERSION_TARGETS[category] || []).includes(targetFormat.toLowerCase().replace('.', ''));
}

export function detectConversionCategory(filename: string, mimeType?: string): ConversionCategory {
  const ext = path.extname(filename).toLowerCase();
  const imgExts = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.tiff', '.tif', '.bmp', '.ico'];
  if (imgExts.includes(ext) || mimeType?.startsWith('image/')) return 'image';

  const vidExts = ['.mp4', '.mkv', '.mov', '.avi', '.webm', '.flv', '.wmv', '.m4v', '.3gp'];
  if (vidExts.includes(ext) || mimeType?.startsWith('video/')) return 'video';

  const audExts = ['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.wma', '.opus'];
  if (audExts.includes(ext) || mimeType?.startsWith('audio/')) return 'audio';

  if (ext === '.pdf' || mimeType === 'application/pdf') return 'document';

  return 'other';
}

export async function executeConversion(
  originalFilename: string,
  inputData: { buffer?: Buffer; localFilePath?: string; cleanupLocalSource?: boolean },
  options: ConversionOptions,
  ownerSessionId?: string
): Promise<ConversionResult> {
  const startTime = Date.now();
  const config = getConfig();

  const convertedDir = path.join(config.downloadDir, 'converted');
  if (!fs.existsSync(convertedDir)) {
    fs.mkdirSync(convertedDir, { recursive: true });
  }

  const id = `cnv_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const safeOriginal = sanitizeWindowsFilename(originalFilename, 'input-file');
  const baseName = path.basename(safeOriginal, path.extname(safeOriginal));
  const category = options.category || detectConversionCategory(safeOriginal);
  const targetFormat = options.targetFormat.toLowerCase().replace('.', '');

  if (!isValidConversionTarget(category, targetFormat)) {
    throw new Error(`Konversi ${category} ke "${targetFormat}" tidak didukung.`);
  }

  let originalSize = 0;
  if (inputData.buffer) {
    originalSize = inputData.buffer.length;
  } else if (inputData.localFilePath && fs.existsSync(inputData.localFilePath)) {
    originalSize = fs.statSync(inputData.localFilePath).size;
  } else {
    throw new Error('Data berkas sumber tidak ditemukan.');
  }

  let finalBuffer: Buffer | null = null;
  let finalPath = '';
  const onDiskFilename = `${baseName} [${id}].${targetFormat}`;
  const userFacingFilename = `${baseName}.${targetFormat}`;
  let finalMime = 'application/octet-stream';

  try {
    // 1. Konversi GAMBAR (dengan auto-orientasi EXIF .rotate() agar foto HP tidak miring)
    if (category === 'image') {
      const buf = inputData.buffer || fs.readFileSync(inputData.localFilePath!);

      if (targetFormat === 'pdf') {
        const doc = await PDFDocument.create();
        const meta = await sharp(buf).metadata();
        const isSwapped =
          typeof meta.orientation === 'number' &&
          meta.orientation >= 5 &&
          meta.orientation <= 8;
        const origWidth = (isSwapped ? meta.height : meta.width) || 600;
        const origHeight = (isSwapped ? meta.width : meta.height) || 800;

        const maxW = 595;
        const maxH = 842;
        const scale = Math.min(1, maxW / origWidth, maxH / origHeight);
        const width = Math.max(1, Math.round(origWidth * scale));
        const height = Math.max(1, Math.round(origHeight * scale));

        const page = doc.addPage([width, height]);
        const jpgBuf = await sharp(buf)
          .rotate()
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 85, mozjpeg: true })
          .toBuffer();
        const embedded = await doc.embedJpg(jpgBuf);
        page.drawImage(embedded, { x: 0, y: 0, width, height });

        const pdfBytes = await doc.save();
        finalBuffer = Buffer.from(pdfBytes);
        finalMime = 'application/pdf';
      } else {
        let pipeline = sharp(buf).rotate();
        switch (targetFormat) {
          case 'png':
            pipeline = pipeline.png({ compressionLevel: 8 });
            finalMime = 'image/png';
            break;
          case 'webp':
            pipeline = pipeline.webp({ quality: 85 });
            finalMime = 'image/webp';
            break;
          case 'avif':
            pipeline = pipeline.avif({ quality: 80 });
            finalMime = 'image/avif';
            break;
          case 'jpg':
          case 'jpeg':
          default:
            pipeline = pipeline
              .flatten({ background: '#ffffff' })
              .jpeg({ quality: 85, mozjpeg: true });
            finalMime = 'image/jpeg';
            break;
        }
        finalBuffer = await pipeline.toBuffer();
      }
    }

    // 1b. Optimasi dokumen PDF (jaga agar hasil tidak lebih besar dari aslinya)
    else if (category === 'document') {
      if (targetFormat !== 'pdf') {
        throw new Error(`Dokumen PDF hanya bisa dioptimasi ke PDF, bukan "${targetFormat}".`);
      }
      const buf = inputData.buffer || fs.readFileSync(inputData.localFilePath!);
      const res = await compressPdf(buf, safeOriginal, { level: 'medium' });
      finalBuffer = res.buffer.length < buf.length ? res.buffer : buf;
      finalMime = res.mimeType;
    }

    // 2. Konversi VIDEO & AUDIO
    else if (category === 'video' || category === 'audio' || category === 'other') {
      let sourcePath = inputData.localFilePath;
      let tempSourceCreated = false;

      if (!sourcePath) {
        sourcePath = path.join(convertedDir, `temp_src_${id}_${safeOriginal}`);
        fs.writeFileSync(sourcePath, inputData.buffer!);
        tempSourceCreated = true;
      }

      finalPath = path.join(convertedDir, onDiskFilename);
      const args: string[] = ['-y', '-i', sourcePath];
      const sourceExt = path.extname(safeOriginal).toLowerCase().replace('.', '');

      const isSameContainerCopy =
        (targetFormat === 'mp4' && sourceExt === 'mp4') ||
        (targetFormat === 'webm' && sourceExt === 'webm');

      if (isSameContainerCopy) {
        args.push('-c', 'copy');
        if (targetFormat === 'mp4') args.push('-movflags', '+faststart');
        finalMime = targetFormat === 'mp4' ? 'video/mp4' : 'video/webm';
      } else if (targetFormat === 'mp4') {
        // Pastikan dimensi genap + yuv420p agar input berdimensi ganjil/GIF berhasil di libx264
        args.push(
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'fast',
          '-crf',
          '22',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart'
        );
        finalMime = 'video/mp4';
      } else if (targetFormat === 'webm') {
        args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus', '-b:a', '128k');
        finalMime = 'video/webm';
      } else if (targetFormat === 'mkv') {
        args.push('-c', 'copy');
        finalMime = 'video/x-matroska';
      } else if (targetFormat === 'gif') {
        args.push('-vf', 'fps=12,scale=480:-1:flags=lanczos');
        finalMime = 'image/gif';
      } else if (targetFormat === 'mp3') {
        args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k');
        finalMime = 'audio/mpeg';
      } else if (targetFormat === 'wav') {
        args.push('-vn', '-c:a', 'pcm_s16le');
        finalMime = 'audio/wav';
      } else if (targetFormat === 'm4a') {
        args.push('-vn', '-c:a', 'aac', '-b:a', '192k');
        finalMime = 'audio/mp4';
      } else if (targetFormat === 'ogg') {
        args.push('-vn', '-c:a', 'libvorbis', '-q:a', '5');
        finalMime = 'audio/ogg';
      } else if (targetFormat === 'flac') {
        args.push('-vn', '-c:a', 'flac');
        finalMime = 'audio/flac';
      } else {
        args.push('-c', 'copy');
      }

      args.push(finalPath);

      const runFfmpeg = (runArgs: string[]) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(config.ffmpegPath, runArgs, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stderr = '';
          let timedOut = false;
          const timeout = setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGKILL');
            } catch {}
          }, FFMPEG_TIMEOUT_MS);

          child.stderr.on('data', (c) => (stderr += c.toString()));
          child.on('close', (code) => {
            clearTimeout(timeout);
            if (timedOut) {
              return reject(new Error('Konversi FFmpeg melebihi batas waktu pemrosesan (15 menit).'));
            }
            if (code === 0) {
              resolve();
            } else {
              reject(new Error(`Konversi gagal (FFmpeg kode ${code}): ${stderr.slice(-250)}`));
            }
          });
          child.on('error', (err) => {
            clearTimeout(timeout);
            reject(new Error(`Gagal menjalankan FFmpeg: ${err.message}`));
          });
        });

      const limiter = getMediaTranscodeLimiter();

      try {
        await limiter(async () => {
          if (targetFormat === 'gif' && !isSameContainerCopy) {
            const palettePath = path.join(convertedDir, `palette_${id}.png`);
            try {
              await runFfmpeg([
                '-y',
                '-i',
                sourcePath!,
                '-vf',
                'fps=12,scale=480:-1:flags=lanczos,palettegen',
                palettePath,
              ]);
              await runFfmpeg([
                '-y',
                '-i',
                sourcePath!,
                '-i',
                palettePath,
                '-lavfi',
                'fps=12,scale=480:-1:flags=lanczos [x]; [x][1:v] paletteuse',
                finalPath,
              ]);
            } catch {
              await runFfmpeg(args);
            } finally {
              try {
                if (fs.existsSync(palettePath)) fs.unlinkSync(palettePath);
              } catch {}
            }
            if (!fs.existsSync(finalPath)) {
              throw new Error('Konversi GIF gagal: file keluaran tidak ditemukan.');
            }
          } else {
            await runFfmpeg(args);
            if (!fs.existsSync(finalPath)) {
              throw new Error('Konversi gagal: file keluaran tidak ditemukan.');
            }
          }
        });
      } finally {
        if (tempSourceCreated && fs.existsSync(sourcePath)) {
          try {
            fs.unlinkSync(sourcePath);
          } catch {}
        }
      }
    } else {
      throw new Error(`Kategori berkas "${category}" belum didukung untuk konversi langsung.`);
    }

    if (finalBuffer) {
      finalPath = path.join(convertedDir, onDiskFilename);
      fs.writeFileSync(finalPath, finalBuffer);
    }

    const finalStats = fs.statSync(finalPath);
    const convertedSize = finalStats.size;

    const result: ConversionResult = {
      id,
      ownerSessionId,
      originalName: safeOriginal,
      convertedName: userFacingFilename,
      category,
      targetFormat,
      originalSize,
      originalSizeFormatted: formatBytes(originalSize),
      convertedSize,
      convertedSizeFormatted: formatBytes(convertedSize),
      filePath: finalPath,
      mimeType: finalMime,
      processingTimeMs: Date.now() - startTime,
      createdAt: Date.now(),
    };

    const map = getConvertedMap();
    map.set(id, result);
    return result;
  } finally {
    if (inputData.cleanupLocalSource && inputData.localFilePath && fs.existsSync(inputData.localFilePath)) {
      try {
        fs.unlinkSync(inputData.localFilePath);
      } catch {}
    }
  }
}

export function getConversionResult(id: string): ConversionResult | undefined {
  const map = getConvertedMap();
  let res = map.get(id);
  const config = getConfig();
  const convertedDir = path.join(config.downloadDir, 'converted');

  if (!res && /^cnv_[A-Za-z0-9_]+$/.test(id) && fs.existsSync(convertedDir)) {
    try {
      const files = fs.readdirSync(convertedDir);
      for (const file of files) {
        if (file.includes(`[${id}]`)) {
          const fullPath = path.join(convertedDir, file);
          const stats = fs.statSync(fullPath);
          const ext = path.extname(file).replace('.', '').toLowerCase();
          const cleanName = file.replace(/\s*\[cnv_[^\]]+\]/g, '');

          res = {
            id,
            originalName: cleanName,
            convertedName: cleanName,
            category: detectConversionCategory(file),
            targetFormat: ext,
            originalSize: stats.size,
            originalSizeFormatted: formatBytes(stats.size),
            convertedSize: stats.size,
            convertedSizeFormatted: formatBytes(stats.size),
            filePath: fullPath,
            mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
            processingTimeMs: 0,
            createdAt: stats.mtimeMs,
          };
          map.set(id, res);
          break;
        }
      }
    } catch {}
  }

  if (!res) return undefined;
  if (!isPathInside(config.downloadDir, res.filePath)) return undefined;
  if (!fs.existsSync(res.filePath)) return undefined;

  return res;
}

export function cleanSessionConvertedFiles(sessionId: string): {
  deletedFiles: number;
  deletedBytes: number;
} {
  const map = getConvertedMap();
  let deletedFiles = 0;
  let deletedBytes = 0;

  for (const [id, res] of map.entries()) {
    if (res.ownerSessionId !== sessionId) continue;
    try {
      if (res.filePath && fs.existsSync(res.filePath)) {
        const stats = fs.statSync(res.filePath);
        fs.unlinkSync(res.filePath);
        deletedFiles++;
        deletedBytes += stats.size;
      }
      map.delete(id);
    } catch {}
  }

  return { deletedFiles, deletedBytes };
}

export function pruneConvertedResults(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
  const map = getConvertedMap();
  const now = Date.now();
  let pruned = 0;

  for (const [id, res] of map.entries()) {
    const exists = res.filePath ? fs.existsSync(res.filePath) : false;
    const age = now - (res.createdAt || 0);
    if (!exists && age > maxAgeMs) {
      map.delete(id);
      pruned++;
    }
  }

  return pruned;
}
