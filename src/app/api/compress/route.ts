import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  executeCompression,
  detectFileCategory,
  toPublicCompressionResult,
} from '@/lib/compressor/service';
import { CompressionOptions } from '@/lib/compressor/types';
import { getConfig } from '@/lib/config';
import { getJobManager } from '@/lib/job-queue';
import { isPathInside, sanitizeWindowsFilename } from '@/lib/security';
import { getOrCreateSessionId, setPrivateSessionCookie } from '@/lib/private-history';

export const dynamic = 'force-dynamic';

const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB

export async function POST(req: NextRequest) {
  try {
    const { sessionId, isNew } = getOrCreateSessionId(req);
    const contentType = req.headers.get('content-type') || '';

    // Tolak ukuran upload > 1 GB lebih awal sebelum req.formData() mengalokasikan memori
    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (!Number.isNaN(declaredBytes) && declaredBytes > MAX_UPLOAD_BYTES + 10 * 1024 * 1024) {
        return NextResponse.json(
          { success: false, error: 'Ukuran file melebihi batas maksimal 1 GB.' },
          { status: 413 }
        );
      }
    }

    // Kasus 1: Upload file via multipart/form-data
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('file') as File | null;
      const optionsRaw = formData.get('options') as string | null;

      if (!file) {
        return NextResponse.json(
          { success: false, error: 'Berkas file tidak ditemukan dalam form upload.' },
          { status: 400 }
        );
      }

      if (file.size > MAX_UPLOAD_BYTES) {
        return NextResponse.json(
          { success: false, error: 'Ukuran file melebihi batas maksimal 1 GB.' },
          { status: 413 }
        );
      }

      const originalName = file.name || 'file-upload';
      let options: CompressionOptions;
      try {
        options = optionsRaw
          ? JSON.parse(optionsRaw)
          : { fileCategory: detectFileCategory(originalName, file.type) };
      } catch {
        options = { fileCategory: detectFileCategory(originalName, file.type) };
      }

      if (!options.fileCategory) {
        options.fileCategory = detectFileCategory(originalName, file.type);
      }

      let result;
      // Alirkan video/audio langsung ke disk tanpa duplikasi ArrayBuffer + Buffer besar di RAM
      if (options.fileCategory === 'video' || options.fileCategory === 'audio') {
        const config = getConfig();
        const compressedDir = path.join(config.downloadDir, 'compressed');
        if (!fs.existsSync(compressedDir)) {
          fs.mkdirSync(compressedDir, { recursive: true });
        }
        const safeName = sanitizeWindowsFilename(originalName, 'upload-media');
        const tempPath = path.join(
          compressedDir,
          `upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeName}`
        );
        const nodeReadable = Readable.fromWeb(file.stream() as unknown as Parameters<typeof Readable.fromWeb>[0]);
        await pipeline(nodeReadable, fs.createWriteStream(tempPath));

        result = await executeCompression(
          originalName,
          { localFilePath: tempPath, cleanupLocalSource: true },
          options,
          sessionId
        );
      } else {
        const arrayBuffer = await file.arrayBuffer();
        if (arrayBuffer.byteLength > MAX_UPLOAD_BYTES) {
          return NextResponse.json(
            { success: false, error: 'Ukuran file melebihi batas maksimal 1 GB.' },
            { status: 413 }
          );
        }
        const buffer = Buffer.from(arrayBuffer);
        result = await executeCompression(originalName, { buffer }, options, sessionId);
      }

      const response = NextResponse.json(
        {
          success: true,
          data: toPublicCompressionResult(result),
        },
        {
          headers: {
            'Cache-Control': 'private, no-store',
            Vary: 'Cookie',
          },
        }
      );
      if (isNew) setPrivateSessionCookie(response, sessionId, req.nextUrl.protocol === 'https:');
      return response;
    }

    // Kasus 2: Kompres berkas lokal dari unduhan milik sesi ini sendiri
    const body = await req.json().catch(() => ({}));
    const { localFilename, options: jsonOptions } = body;

    if (!localFilename || typeof localFilename !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Nama file lokal atau upload file diperlukan.' },
        { status: 400 }
      );
    }

    const ownedJob = getJobManager().getOwnedCompletedJobByFilename(sessionId, localFilename);
    const config = getConfig();
    if (
      !ownedJob ||
      !ownedJob.outputFilepath ||
      !isPathInside(config.downloadDir, ownedJob.outputFilepath) ||
      !fs.existsSync(ownedJob.outputFilepath)
    ) {
      return NextResponse.json(
        { success: false, error: 'File lokal tidak ditemukan atau tidak termasuk sesi Anda.' },
        { status: 404 }
      );
    }

    const options: CompressionOptions = jsonOptions || {
      fileCategory: detectFileCategory(localFilename),
    };

    const result = await executeCompression(
      path.basename(ownedJob.outputFilepath),
      { localFilePath: ownedJob.outputFilepath },
      options,
      sessionId
    );

    const response = NextResponse.json(
      {
        success: true,
        data: toPublicCompressionResult(result),
      },
      {
        headers: {
          'Cache-Control': 'private, no-store',
          Vary: 'Cookie',
        },
      }
    );
    if (isNew) setPrivateSessionCookie(response, sessionId, req.nextUrl.protocol === 'https:');
    return response;
  } catch (err: unknown) {
    const error = err as Error;
    return NextResponse.json(
      { success: false, error: error.message || 'Gagal memproses kompresi file.' },
      { status: 500 }
    );
  }
}
