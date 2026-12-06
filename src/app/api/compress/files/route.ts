import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getConfig } from '@/lib/config';
import { getJobManager } from '@/lib/job-queue';
import { formatBytes } from '@/lib/media-service';
import { detectFileCategory } from '@/lib/compressor/service';
import { isPathInside } from '@/lib/security';
import { getOrCreateSessionId, setPrivateSessionCookie } from '@/lib/private-history';

export const dynamic = 'force-dynamic';

// Hanya tampilkan berkas unduhan milik sesi browser peminta (tutup kebocoran lintas sesi)
export async function GET(req: NextRequest) {
  const config = getConfig();
  const { sessionId, isNew } = getOrCreateSessionId(req);

  try {
    const ownedJobs = getJobManager().listJobs({ sessionId, limit: 100 });
    const seen = new Set<string>();
    const files: Array<{
      filename: string;
      category: string;
      size: number;
      sizeFormatted: string;
      mtime: number;
    }> = [];

    for (const job of ownedJobs) {
      if (job.status !== 'completed' || !job.outputFilepath || !job.outputFilename) continue;
      if (!isPathInside(config.downloadDir, job.outputFilepath)) continue;
      if (!fs.existsSync(job.outputFilepath)) continue;

      const filename = path.basename(job.outputFilename);
      if (seen.has(filename)) continue;
      seen.add(filename);

      try {
        const stats = fs.statSync(job.outputFilepath);
        files.push({
          filename,
          category: detectFileCategory(filename),
          size: stats.size,
          sizeFormatted: formatBytes(stats.size),
          mtime: stats.mtimeMs,
        });
      } catch {}
    }

    files.sort((a, b) => b.mtime - a.mtime);

    const response = NextResponse.json(
      {
        success: true,
        data: files,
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
      { success: false, error: error.message || 'Gagal membaca daftar file.' },
      { status: 500 }
    );
  }
}
