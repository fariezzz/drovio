import { NextRequest, NextResponse } from 'next/server';
import { getJobManager } from '@/lib/job-queue';
import {
  validateAndSanitizeUrl,
  detectPlatform,
  checkHostResolvesPublic,
  isValidQualityId,
} from '@/lib/security';
import { DownloadRequest, Job } from '@/lib/types';
import { deletePreviewMedia } from '@/lib/preview-service';
import { getOrCreateSessionId, setPrivateSessionCookie } from '@/lib/private-history';
import { toPublicJobs } from '@/lib/job-access';

export const dynamic = 'force-dynamic';

interface BatchItemPayload {
  url: string;
  type?: 'video' | 'audio';
  qualityId?: string;
  title?: string;
  thumbnail?: string;
  youtubeClient?: 'android';
  estimatedSizeBytes?: number;
  durationSeconds?: number;
}

export async function POST(req: NextRequest) {
  try {
    const { sessionId, isNew } = getOrCreateSessionId(req);
    const body = await req.json().catch(() => ({}));
    const { items, urls, type = 'video', qualityId = 'best' } = body;

    const rawList: BatchItemPayload[] = [];

    if (Array.isArray(items) && items.length > 0) {
      for (const it of items) {
        if (it && typeof it.url === 'string') {
          rawList.push(it);
        }
      }
    } else if (Array.isArray(urls) && urls.length > 0) {
      for (const u of urls) {
        if (typeof u === 'string') {
          rawList.push({ url: u, type, qualityId });
        }
      }
    }

    if (rawList.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Daftar media tidak boleh kosong.' },
        { status: 400 }
      );
    }

    const manager = getJobManager();
    const createdJobs: Job[] = [];
    const errors: { url: string; error: string }[] = [];

    const sliceList = rawList.slice(0, 20);

    for (let i = 0; i < sliceList.length; i++) {
      const item = sliceList[i];
      const validation = validateAndSanitizeUrl(item.url);
      if (!validation.valid || !validation.url) {
        errors.push({ url: item.url, error: validation.error || 'URL tidak valid' });
        continue;
      }

      const dnsCheck = await checkHostResolvesPublic(new URL(validation.url).hostname);
      if (!dnsCheck.ok) {
        errors.push({ url: item.url, error: dnsCheck.error || 'Domain ditolak demi keamanan.' });
        continue;
      }

      const platformInfo = detectPlatform(validation.url);
      const chosenType: 'video' | 'audio' = item.type === 'audio' ? 'audio' : 'video';
      const defaultQuality = chosenType === 'audio' ? 'mp3-best' : 'best';
      const chosenQuality =
        typeof item.qualityId === 'string' && isValidQualityId(chosenType, item.qualityId)
          ? item.qualityId
          : defaultQuality;

      const safeEstimatedBytes =
        typeof item.estimatedSizeBytes === 'number' &&
        Number.isFinite(item.estimatedSizeBytes) &&
        item.estimatedSizeBytes > 0 &&
        item.estimatedSizeBytes <= 100 * 1024 * 1024 * 1024
          ? Math.round(item.estimatedSizeBytes)
          : undefined;

      const safeDurationSec =
        typeof item.durationSeconds === 'number' &&
        Number.isFinite(item.durationSeconds) &&
        item.durationSeconds > 0 &&
        item.durationSeconds <= 86400
          ? item.durationSeconds
          : undefined;

      const downloadReq: DownloadRequest = {
        url: validation.url,
        type: chosenType,
        qualityId: chosenQuality,
        youtubeClient: item.youtubeClient === 'android' ? 'android' : undefined,
        estimatedSizeBytes: safeEstimatedBytes,
        durationSeconds: safeDurationSec,
      };

      const jobTitle =
        item.title && typeof item.title === 'string'
          ? item.title.slice(0, 200)
          : `Unduhan ${platformInfo.platformName} #${i + 1}`;

      const job = manager.createJob(downloadReq, {
        title: jobTitle,
        ownerSessionId: sessionId,
        platform: platformInfo.platform,
        platformName: platformInfo.platformName,
        thumbnail: typeof item.thumbnail === 'string' ? item.thumbnail : undefined,
      });

      createdJobs.push(job);
      deletePreviewMedia(validation.url);
    }

    if (createdJobs.length === 0 && errors.length > 0) {
      return NextResponse.json(
        { success: false, error: errors[0].error, details: errors },
        { status: 400 }
      );
    }

    const response = NextResponse.json(
      {
        success: true,
        count: createdJobs.length,
        data: toPublicJobs(createdJobs),
        errors: errors.length > 0 ? errors : undefined,
      },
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
      { success: false, error: error.message || 'Gagal membuat antrean unduhan batch.' },
      { status: 500 }
    );
  }
}
