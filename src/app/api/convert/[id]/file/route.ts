import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getConversionResult } from '@/lib/converter/service';
import { getOrCreateSessionId } from '@/lib/private-history';
import { canAccessPrivateJob } from '@/lib/job-access';
import { verifyShareToken } from '@/lib/share-token';
import { createFileWebStream } from '@/lib/stream-response';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{
    id: string;
  }>;
}

export async function GET(req: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const { sessionId } = getOrCreateSessionId(req);
  const result = getConversionResult(id);

  const shareToken = req.nextUrl.searchParams.get('share');
  const isOwner = Boolean(result && canAccessPrivateJob(result.ownerSessionId, sessionId));
  const hasValidShare = Boolean(result && verifyShareToken('convert', id, shareToken));

  if (!result || (!isOwner && !hasValidShare) || !result.filePath || !fs.existsSync(result.filePath)) {
    return NextResponse.json(
      { success: false, error: 'Berkas hasil konversi tidak ditemukan atau telah kedaluwarsa.' },
      { status: 404 }
    );
  }

  try {
    const stats = fs.statSync(result.filePath);
    const filename =
      result.convertedName || path.basename(result.filePath).replace(/\s*\[cnv_[^\]]+\]/g, '');
    const safeAscii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    const encodedFilename = encodeURIComponent(filename);

    const webStream = createFileWebStream(result.filePath);

    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': result.mimeType || 'application/octet-stream',
        'Content-Length': stats.size.toString(),
        'Content-Disposition': `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedFilename}`,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
    });
  } catch (err: unknown) {
    const error = err as Error;
    return NextResponse.json(
      { success: false, error: `Gagal membaca berkas: ${error.message}` },
      { status: 500 }
    );
  }
}
