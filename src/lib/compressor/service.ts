import fs from 'fs';
import path from 'path';
import { getConfig } from '../config';
import { sanitizeWindowsFilename, isPathInside } from '../security';
import { formatBytes } from '../media-service';
import { createShareToken } from '../share-token';
import { compressImage } from './image';
import { compressPdf } from './pdf';
import { compressVideo, compressAudio } from './media';
import { compressGeneric } from './generic';
import type {
  FileCategory,
  CompressionOptions,
  CompressionResult,
  PublicCompressionResult,
} from './types';

declare global {
  // eslint-disable-next-line no-var
  var __compressedResultsInstance: Map<string, CompressionResult> | undefined;
}

function getCompressedMap(): Map<string, CompressionResult> {
  if (!global.__compressedResultsInstance) {
    global.__compressedResultsInstance = new Map<string, CompressionResult>();
  }
  return global.__compressedResultsInstance;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  m4v: 'video/x-m4v',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  wma: 'audio/x-ms-wma',
  txt: 'text/plain',
  zip: 'application/zip',
  gz: 'application/gzip',
};

export function toPublicCompressionResult(result: CompressionResult): PublicCompressionResult {
  const { filePath: _filePath, ownerSessionId: _ownerSessionId, ...publicRes } = result;
  return {
    ...publicRes,
    shareToken: createShareToken('compress', result.id),
  };
}

export function detectFileCategory(filename: string, mimeType?: string): FileCategory {
  const ext = path.extname(filename).toLowerCase();

  const imageExts = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.tiff', '.tif', '.bmp'];
  if (imageExts.includes(ext) || (mimeType && mimeType.startsWith('image/'))) {
    return 'image';
  }

  if (ext === '.pdf' || mimeType === 'application/pdf') {
    return 'pdf';
  }

  const videoExts = ['.mp4', '.mkv', '.mov', '.avi', '.webm', '.flv', '.wmv', '.m4v', '.3gp'];
  if (videoExts.includes(ext) || (mimeType && mimeType.startsWith('video/'))) {
    return 'video';
  }

  const audioExts = ['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.wma', '.opus'];
  if (audioExts.includes(ext) || (mimeType && mimeType.startsWith('audio/'))) {
    return 'audio';
  }

  return 'generic';
}

export async function executeCompression(
  originalFilename: string,
  inputData: { buffer?: Buffer; localFilePath?: string; cleanupLocalSource?: boolean },
  options: CompressionOptions,
  ownerSessionId?: string
): Promise<CompressionResult> {
  const startTime = Date.now();
  const config = getConfig();

  const compressedDir = path.join(config.downloadDir, 'compressed');
  if (!fs.existsSync(compressedDir)) {
    fs.mkdirSync(compressedDir, { recursive: true });
  }

  const id = `cmp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const safeOriginalName = sanitizeWindowsFilename(originalFilename, 'file-input');
  const baseName = path.basename(safeOriginalName, path.extname(safeOriginalName));
  const category = options.fileCategory || detectFileCategory(safeOriginalName);

  let originalSize = 0;
  let finalBuffer: Buffer | null = null;
  let finalPath = '';
  let finalFilename = '';
  let finalMimeType = 'application/octet-stream';

  if (inputData.buffer) {
    originalSize = inputData.buffer.length;
  } else if (inputData.localFilePath && fs.existsSync(inputData.localFilePath)) {
    const stats = fs.statSync(inputData.localFilePath);
    originalSize = stats.size;
  } else {
    throw new Error('Data input file tidak ditemukan atau kosong.');
  }

  let tempSourcePath: string | undefined;
  let shouldCleanupTempSource = false;

  try {
    if (category === 'image') {
      const buf = inputData.buffer || fs.readFileSync(inputData.localFilePath!);
      const res = await compressImage(buf, safeOriginalName, options.image || { level: 'medium' });
      finalBuffer = res.buffer;
      const ext = path.extname(res.outputFilename);
      finalFilename = `${baseName} [${id}]${ext}`;
      finalMimeType = res.mimeType;
    } else if (category === 'pdf') {
      const buf = inputData.buffer || fs.readFileSync(inputData.localFilePath!);
      const res = await compressPdf(buf, safeOriginalName, options.pdf || { level: 'medium' });
      finalBuffer = res.buffer;
      finalFilename = `${baseName} [${id}].pdf`;
      finalMimeType = res.mimeType;
    } else if (category === 'video') {
      tempSourcePath = inputData.localFilePath;
      if (!tempSourcePath) {
        tempSourcePath = path.join(compressedDir, `temp_${id}_${safeOriginalName}`);
        fs.writeFileSync(tempSourcePath, inputData.buffer!);
        shouldCleanupTempSource = true;
      }

      // Teruskan baseName asli agar hasil kompresi tidak diawali 'temp_cmp_...'
      const res = await compressVideo(
        tempSourcePath,
        compressedDir,
        options.video || { level: 'medium' },
        id,
        baseName
      );
      finalPath = res.outputPath;
      finalFilename = path.basename(finalPath);
      finalMimeType = res.mimeType;
    } else if (category === 'audio') {
      tempSourcePath = inputData.localFilePath;
      if (!tempSourcePath) {
        tempSourcePath = path.join(compressedDir, `temp_${id}_${safeOriginalName}`);
        fs.writeFileSync(tempSourcePath, inputData.buffer!);
        shouldCleanupTempSource = true;
      }

      const res = await compressAudio(
        tempSourcePath,
        compressedDir,
        options.audio || { bitrate: '128k' },
        id,
        baseName
      );
      finalPath = res.outputPath;
      finalFilename = path.basename(finalPath);
      finalMimeType = res.mimeType;
    } else {
      const buf = inputData.buffer || fs.readFileSync(inputData.localFilePath!);
      const res = compressGeneric(buf, safeOriginalName, options.generic);
      finalBuffer = res.buffer;
      finalFilename = `${safeOriginalName} [${id}].gz`;
      finalMimeType = res.mimeType;
    }

    if (finalBuffer) {
      finalPath = path.join(compressedDir, finalFilename);
      fs.writeFileSync(finalPath, finalBuffer);
    }

    let finalStats = fs.statSync(finalPath);
    let compressedSize = finalStats.size;

    // Jangan pernah mengembalikan file yang lebih besar dari aslinya
    let originalKept = false;
    if (compressedSize >= originalSize && originalSize > 0) {
      const originalExt = path.extname(safeOriginalName).toLowerCase();
      const keptFilename = `${baseName} [${id}]${originalExt}`;
      const keptPath = path.join(compressedDir, keptFilename);
      try {
        if (inputData.buffer) {
          fs.writeFileSync(keptPath, inputData.buffer);
        } else if (inputData.localFilePath && fs.existsSync(inputData.localFilePath)) {
          fs.copyFileSync(inputData.localFilePath, keptPath);
        }
        if (fs.existsSync(keptPath) && path.resolve(keptPath) !== path.resolve(finalPath)) {
          try {
            fs.unlinkSync(finalPath);
          } catch {}
        }
        finalPath = keptPath;
        finalFilename = keptFilename;
        finalMimeType = MIME_BY_EXT[originalExt.replace('.', '')] || 'application/octet-stream';
        finalStats = fs.statSync(finalPath);
        compressedSize = finalStats.size;
        originalKept = true;
      } catch {
        finalStats = fs.statSync(finalPath);
        compressedSize = finalStats.size;
      }
    }

    const savedBytes = Math.max(0, originalSize - compressedSize);
    const savedPercent =
      originalSize > 0 ? Math.max(0, Number(((savedBytes / originalSize) * 100).toFixed(1))) : 0;

    const userFacingName = finalFilename.replace(/\s*\[cmp_[^\]]+\]/g, '');

    const result: CompressionResult = {
      id,
      ownerSessionId,
      originalName: safeOriginalName,
      compressedName: userFacingName,
      fileCategory: category,
      originalSize,
      originalSizeFormatted: formatBytes(originalSize),
      compressedSize,
      compressedSizeFormatted: formatBytes(compressedSize),
      savedBytes,
      savedPercent,
      filePath: finalPath,
      mimeType: finalMimeType,
      processingTimeMs: Date.now() - startTime,
      createdAt: Date.now(),
      originalKept,
    };

    const map = getCompressedMap();
    map.set(id, result);
    return result;
  } finally {
    if (shouldCleanupTempSource && tempSourcePath && fs.existsSync(tempSourcePath)) {
      try {
        fs.unlinkSync(tempSourcePath);
      } catch {}
    }
    if (inputData.cleanupLocalSource && inputData.localFilePath && fs.existsSync(inputData.localFilePath)) {
      try {
        fs.unlinkSync(inputData.localFilePath);
      } catch {}
    }
  }
}

export function getCompressionResult(id: string): CompressionResult | undefined {
  const map = getCompressedMap();
  let result = map.get(id);
  const config = getConfig();
  const compressedDir = path.join(config.downloadDir, 'compressed');

  // Fallback scan disk jika state memori hilang antar worker Next.js
  if (!result && /^cmp_[A-Za-z0-9_]+$/.test(id) && fs.existsSync(compressedDir)) {
    try {
      const files = fs.readdirSync(compressedDir);
      for (const file of files) {
        if (file.includes(`[${id}]`)) {
          const fullPath = path.join(compressedDir, file);
          const stats = fs.statSync(fullPath);
          const ext = path.extname(file).replace('.', '').toLowerCase();
          const cleanName = file.replace(/\s*\[cmp_[^\]]+\]/g, '');

          result = {
            id,
            originalName: cleanName,
            compressedName: cleanName,
            fileCategory: detectFileCategory(file),
            originalSize: stats.size,
            originalSizeFormatted: formatBytes(stats.size),
            compressedSize: stats.size,
            compressedSizeFormatted: formatBytes(stats.size),
            savedBytes: 0,
            savedPercent: 0,
            filePath: fullPath,
            mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
            processingTimeMs: 0,
            createdAt: stats.mtimeMs,
          };
          map.set(id, result);
          break;
        }
      }
    } catch {}
  }

  if (!result) return undefined;
  if (!isPathInside(config.downloadDir, result.filePath)) return undefined;
  if (!fs.existsSync(result.filePath)) return undefined;

  return result;
}

export function cleanSessionCompressedFiles(sessionId: string): {
  deletedFiles: number;
  deletedBytes: number;
} {
  const map = getCompressedMap();
  let deletedFiles = 0;
  let deletedBytes = 0;

  for (const [id, result] of map.entries()) {
    if (result.ownerSessionId !== sessionId) continue;
    try {
      if (result.filePath && fs.existsSync(result.filePath)) {
        const stats = fs.statSync(result.filePath);
        fs.unlinkSync(result.filePath);
        deletedFiles++;
        deletedBytes += stats.size;
      }
      map.delete(id);
    } catch {}
  }

  return { deletedFiles, deletedBytes };
}

export function pruneCompressedResults(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
  const map = getCompressedMap();
  const now = Date.now();
  let pruned = 0;

  for (const [id, result] of map.entries()) {
    const exists = result.filePath ? fs.existsSync(result.filePath) : false;
    const age = now - (result.createdAt || 0);
    if (!exists && age > maxAgeMs) {
      map.delete(id);
      pruned++;
    }
  }

  return pruned;
}
