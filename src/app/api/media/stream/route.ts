import { NextRequest } from 'next/server';
import fs from 'fs';
import { validateAndSanitizeUrl } from '@/lib/security';
import { ensurePreviewMedia, getPreviewFilePath } from '@/lib/preview-service';
import { createFileWebStream } from '@/lib/stream-response';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const rawUrl = searchParams.get('url');

    if (!rawUrl) {
      return new Response('URL parameter tidak ditemukan.', { status: 400 });
    }

    const validation = validateAndSanitizeUrl(rawUrl);
    if (!validation.valid || !validation.url) {
      return new Response(validation.error || 'URL tidak valid.', { status: 400 });
    }

    const safeUrl = validation.url;
    let filePath = getPreviewFilePath(safeUrl);

    if (!fs.existsSync(filePath)) {
      const res = await ensurePreviewMedia(safeUrl);
      if (!res.ready || !res.filePath || !fs.existsSync(res.filePath)) {
        return new Response(res.error || 'Media preview gagal disiapkan.', { status: 404 });
      }
      filePath = res.filePath;
    }

    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize <= 0) {
      return new Response('Berkas pratinjau kosong.', { status: 404 });
    }

    const rangeHeader = req.headers.get('range');

    // Dukungan HTTP 206 Partial Content dengan stream cancel-safe
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const parts = rangeHeader.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;

      if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || end >= fileSize || start > end) {
        return new Response('Rentang byte tidak valid.', {
          status: 416,
          headers: { 'Content-Range': `bytes */${fileSize}` },
        });
      }

      const chunkSize = end - start + 1;
      const webStream = createFileWebStream(filePath, { start, end });

      return new Response(webStream, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(chunkSize),
          'Content-Type': 'video/mp4',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    // Streaming penuh jika tanpa range header
    const webStream = createFileWebStream(filePath);

    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Length': String(fileSize),
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/mp4',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  } catch (err: unknown) {
    const error = err as Error;
    return new Response(`Kesalahan server saat streaming: ${error.message}`, { status: 500 });
  }
}
