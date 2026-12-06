import { NextRequest, NextResponse } from 'next/server';
import { getJobManager } from '@/lib/job-queue';
import {
  validateAndSanitizeUrl,
  detectPlatform,
  checkHostResolvesPublic,
  isValidTrimTimestamp,
  isValidSubtitleLang,
  isValidQualityId,
} from '@/lib/security';
import { DownloadRequest } from '@/lib/types';
import { deletePreviewMedia } from '@/lib/preview-service';
import { getOrCreateSessionId, setPrivateSessionCookie } from '@/lib/private-history';
import { toPublicJob, toPublicJobs } from '@/lib/job-access';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const manager = getJobManager();
  const { sessionId, isNew } = getOrCreateSessionId(req);
  const jobs = manager.listJobs({ sessionId, limit: 30 });
  const response = NextResponse.json(
    {
      success: true,
      data: toPublicJobs(jobs),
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

export async function POST(req: NextRequest) {
  try {
    const { sessionId, isNew } = getOrCreateSessionId(req);
    const body = await req.json().catch(() => ({}));
    const {
      url,
      type,
      qualityId,
      title,
      thumbnail,
      trimStart,
      trimEnd,
      subtitleLang,
      youtubeClient,
      estimatedSizeBytes,
      durationSeconds,
    } = body;

    if (!url || typeof url !== 'string') {
      return NextResponse.json(
        { success: false, error: 'URL media diperlukan.' },
        { status: 400 }
      );
    }

    const validation = validateAndSanitizeUrl(url);
    if (!validation.valid || !validation.url) {
      return NextResponse.json(
        { success: false, error: validation.error || 'URL tidak valid.' },
        { status: 400 }
      );
    }

    const dnsCheck = await checkHostResolvesPublic(new URL(validation.url).hostname);
    if (!dnsCheck.ok) {
      return NextResponse.json(
        { success: false, error: dnsCheck.error || 'Domain ditolak demi keamanan.' },
        { status: 400 }
      );
    }

    if (type !== 'video' && type !== 'audio') {
      return NextResponse.json(
        { success: false, error: 'Tipe media harus berupa "video" atau "audio".' },
        { status: 400 }
      );
    }

    if (!qualityId || typeof qualityId !== 'string' || !isValidQualityId(type, qualityId)) {
      return NextResponse.json(
        { success: false, error: 'Pilihan format atau kualitas media tidak valid.' },
        { status: 400 }
      );
    }

    let safeTrimStart: string | undefined;
    if (typeof trimStart === 'string' && trimStart.trim()) {
      if (!isValidTrimTimestamp(trimStart)) {
        return NextResponse.json(
          { success: false, error: 'Format waktu awal potongan (trimStart) tidak valid.' },
          { status: 400 }
        );
      }
      safeTrimStart = trimStart.trim();
    }

    let safeTrimEnd: string | undefined;
    if (typeof trimEnd === 'string' && trimEnd.trim()) {
      if (!isValidTrimTimestamp(trimEnd)) {
        return NextResponse.json(
          { success: false, error: 'Format waktu akhir potongan (trimEnd) tidak valid.' },
          { status: 400 }
        );
      }
      safeTrimEnd = trimEnd.trim();
    }

    let safeSubtitleLang: string | undefined;
    if (typeof subtitleLang === 'string' && subtitleLang.trim() && subtitleLang.trim() !== 'none') {
      if (!isValidSubtitleLang(subtitleLang)) {
        return NextResponse.json(
          { success: false, error: 'Kode bahasa subtitle tidak valid.' },
          { status: 400 }
        );
      }
      safeSubtitleLang = subtitleLang.trim();
    }

    const safeEstimatedSizeBytes =
      typeof estimatedSizeBytes === 'number' &&
      Number.isFinite(estimatedSizeBytes) &&
      estimatedSizeBytes > 0 &&
      estimatedSizeBytes <= 100 * 1024 * 1024 * 1024
        ? Math.round(estimatedSizeBytes)
        : undefined;

    const safeDurationSeconds =
      typeof durationSeconds === 'number' &&
      Number.isFinite(durationSeconds) &&
      durationSeconds > 0 &&
      durationSeconds <= 86400
        ? durationSeconds
        : undefined;

    const platformInfo = detectPlatform(validation.url);
    const downloadReq: DownloadRequest = {
      url: validation.url,
      type,
      qualityId,
      trimStart: safeTrimStart,
      trimEnd: safeTrimEnd,
      subtitleLang: type === 'video' ? safeSubtitleLang : undefined,
      youtubeClient: youtubeClient === 'android' ? 'android' : undefined,
      estimatedSizeBytes: safeEstimatedSizeBytes,
      durationSeconds: safeDurationSeconds,
    };

    const manager = getJobManager();
    const job = manager.createJob(downloadReq, {
      title: title && typeof title === 'string' ? title.slice(0, 200) : 'Media Unduhan',
      ownerSessionId: sessionId,
      platform: platformInfo.platform,
      platformName: platformInfo.platformName,
      thumbnail: typeof thumbnail === 'string' ? thumbnail : undefined,
    });

    deletePreviewMedia(validation.url);

    const response = NextResponse.json(
      { success: true, data: toPublicJob(job) },
      {
        status: 201,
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
      { success: false, error: error.message || 'Gagal membuat tugas unduhan.' },
      { status: 500 }
    );
  }
}
