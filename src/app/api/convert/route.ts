import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  executeConversion,
  detectConversionCategory,
  isValidConversionTarget,
  toPublicConversionResult,
} from '@/lib/converter/service';
import { ConversionOptions } from '@/lib/converter/types';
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

    // Kasus 1: Upload via FormData
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('file') as File | null;
      const optionsRaw = formData.get('options') as string | null;

      if (!file) {
        return NextResponse.json(
          { success: false, error: 'Berkas tidak ditemukan dalam form upload.' },
          { status: 400 }
        );
      }

      if (file.size > MAX_UPLOAD_BYTES) {
        return NextResponse.json(
          { success: false, error: 'Ukuran file melebihi batas maksimal 1 GB.' },
          { status: 413 }
        );
      }

      const originalName = file.name || 'berkas-input';
      let options: ConversionOptions;
      try {
        options = optionsRaw
          ? JSON.parse(optionsRaw)
          : { category: detectConversionCategory(originalName, file.type), targetFormat: 'mp4' };
      } catch {
        options = { category: detectConversionCategory(originalName, file.type), targetFormat: 'mp4' };
      }

      if (!options.targetFormat) {
        return NextResponse.json(
          { success: false, error: 'Format target konversi belum dipilih.' },
          { status: 400 }
        );
      }

      const cat1 = options.category || detectConversionCategory(originalName, file.type);
      options.category = cat1;
      if (!isValidConversionTarget(cat1, options.targetFormat)) {
        return NextResponse.json(
          { success: false, error: `Konversi ${cat1} ke "${options.targetFormat}" tidak didukung.` },
          { status: 400 }
        );
      }

      let result;
      if (cat1 === 'video' || cat1 === 'audio' || cat1 === 'other') {
        const config = getConfig();
        const convertedDir = path.join(config.downloadDir, 'converted');
        if (!fs.existsSync(convertedDir)) {
          fs.mkdirSync(convertedDir, { recursive: true });
        }
        const safeName = sanitizeWindowsFilename(originalName, 'upload-media');
        const tempPath = path.join(
          convertedDir,
          `upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeName}`
        );
        const nodeReadable = Readable.fromWeb(file.stream() as unknown as Parameters<typeof Readable.fromWeb>[0]);
        await pipeline(nodeReadable, fs.createWriteStream(tempPath));

        result = await executeConversion(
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
        result = await executeConversion(originalName, { buffer }, options, sessionId);
      }

      const response = NextResponse.json(
        { success: true, data: toPublicConversionResult(result) },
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

    // Kasus 2: Berkas lokal dari unduhan milik sesi ini sendiri
    const body = await req.json().catch(() => ({}));
    const { localFilename, options } = body;

    if (!localFilename || typeof localFilename !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Nama berkas lokal diperlukan.' },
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
        { success: false, error: 'Berkas lokal tidak ditemukan atau tidak termasuk sesi Anda.' },
        { status: 404 }
      );
    }

    const convOptions: ConversionOptions = options || {
      category: detectConversionCategory(localFilename),
      targetFormat: 'mp4',
    };

    const cat2 = convOptions.category || detectConversionCategory(localFilename);
    convOptions.category = cat2;
    if (!convOptions.targetFormat || !isValidConversionTarget(cat2, convOptions.targetFormat)) {
      return NextResponse.json(
        { success: false, error: `Konversi ${cat2} ke "${convOptions.targetFormat}" tidak didukung.` },
        { status: 400 }
      );
    }

    const result = await executeConversion(
      path.basename(ownedJob.outputFilepath),
      { localFilePath: ownedJob.outputFilepath },
      convOptions,
      sessionId
    );

    const response = NextResponse.json(
      { success: true, data: toPublicConversionResult(result) },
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
      { success: false, error: error.message || 'Gagal mengonversi berkas.' },
      { status: 500 }
    );
  }
}
