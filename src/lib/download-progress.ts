import type { Job, JobStage } from './types';

// Template progres yt-dlp berbasis angka mentah agar bebas dari string "N/A", "Unknown",
// dan inkonsistensi satuan MiB vs MB.
export const YTDLP_PROGRESS_TEMPLATE =
  'DOWNLOAD_PROGRESS:%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s|%(progress._percent_str)s|%(info.vcodec)s|%(info.acodec)s';

const MISSING_TOKENS = new Set([
  '',
  'na',
  'n/a',
  '~na',
  '~n/a',
  'none',
  'null',
  'undefined',
  'unknown',
  'unknown b/s',
  'nan',
  'inf',
  'infinity',
]);

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, '');
}

export function isMissingMetric(raw: string | undefined | null): boolean {
  if (!raw) return true;
  const cleaned = stripAnsi(raw).replace(/^~\s*/, '').trim().toLowerCase();
  return MISSING_TOKENS.has(cleaned) || cleaned.includes('n/a') || cleaned.includes('unknown');
}

export function parseNonNegativeNumber(raw: string | undefined | null): number | undefined {
  if (isMissingMetric(raw)) return undefined;
  const cleaned = stripAnsi(raw!).trim().replace(/%$/, '');
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

export function formatBytesClean(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  const decimals = i === 0 ? 0 : value >= 100 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[i]}`;
}

export function formatSpeedClean(bytesPerSec?: number): string | undefined {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return undefined;
  }
  return `${formatBytesClean(bytesPerSec)}/s`;
}

export function formatEtaIndonesian(seconds?: number): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  const s = Math.ceil(seconds);
  if (s <= 0) return '< 1 dtk';
  if (s < 60) return `${s} dtk`;
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const remSec = s % 60;
  if (hrs > 0) {
    return mins > 0 ? `${hrs} jam ${mins} mnt` : `${hrs} jam`;
  }
  return remSec > 0 ? `${mins} mnt ${remSec.toString().padStart(2, '0')} dtk` : `${mins} mnt`;
}

// Parse timestamp HH:MM:SS.d atau MM:SS.d menjadi detik
export function parseTimestampToSeconds(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return undefined;
}

export function computeTargetDurationSeconds(job: Pick<Job, 'trimStart' | 'trimEnd' | 'durationSeconds'>): number | undefined {
  const start = parseTimestampToSeconds(job.trimStart) ?? 0;
  const end = parseTimestampToSeconds(job.trimEnd);
  if (end !== undefined && end > start) {
    return end - start;
  }
  if (typeof job.durationSeconds === 'number' && job.durationSeconds > 0) {
    return Math.max(0.5, job.durationSeconds - start);
  }
  return undefined;
}

export interface ParsedYtdlpProgress {
  status: 'downloading' | 'finished' | 'error' | 'unknown';
  downloadedBytes?: number;
  totalBytes?: number;
  totalBytesEstimate?: number;
  speedBytesPerSec?: number;
  etaSeconds?: number;
  fragmentIndex?: number;
  fragmentCount?: number;
  percent?: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

export function parseYtdlpProgressLine(line: string): ParsedYtdlpProgress | null {
  const clean = stripAnsi(line).trim();
  if (!clean.startsWith('DOWNLOAD_PROGRESS:')) return null;

  const parts = clean.substring('DOWNLOAD_PROGRESS:'.length).split('|');
  if (parts.length < 9) return null;

  const rawStatus = parts[0].trim().toLowerCase();
  const status =
    rawStatus === 'downloading' || rawStatus === 'finished' || rawStatus === 'error'
      ? rawStatus
      : 'unknown';

  const downloadedBytes = parseNonNegativeNumber(parts[1]);
  const totalBytes = parseNonNegativeNumber(parts[2]);
  const totalBytesEstimate = parseNonNegativeNumber(parts[3]);
  const speedBytesPerSec = parseNonNegativeNumber(parts[4]);
  const etaSeconds = parseNonNegativeNumber(parts[5]);
  const fragmentIndex = parseNonNegativeNumber(parts[6]);
  const fragmentCount = parseNonNegativeNumber(parts[7]);
  const percent = parseNonNegativeNumber(parts[8]);

  const vcodec = (parts[9] || '').trim().toLowerCase();
  const acodec = (parts[10] || '').trim().toLowerCase();
  const hasVideo = Boolean(vcodec && vcodec !== 'none' && !isMissingMetric(vcodec));
  const hasAudio = Boolean(acodec && acodec !== 'none' && !isMissingMetric(acodec));

  return {
    status,
    downloadedBytes,
    totalBytes,
    totalBytesEstimate,
    speedBytesPerSec,
    etaSeconds,
    fragmentIndex,
    fragmentCount,
    percent,
    hasVideo,
    hasAudio,
  };
}

export interface ParsedFfmpegProgress {
  timeSeconds?: number;
  sizeBytes?: number;
  bitrateBytesPerSec?: number;
  speedMultiplier?: number;
}

export function parseFfmpegStderrLine(line: string): ParsedFfmpegProgress | null {
  const clean = stripAnsi(line).trim();
  if (!clean || (!clean.includes('time=') && !clean.includes('size='))) {
    return null;
  }

  let timeSeconds: number | undefined;
  const timeMatch = clean.match(/time=\s*(\d{1,3}:\d{2}:\d{2}(?:\.\d+)?)/);
  if (timeMatch) {
    timeSeconds = parseTimestampToSeconds(timeMatch[1]);
  }

  let sizeBytes: number | undefined;
  const sizeMatch = clean.match(/size=\s*([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)/i);
  if (sizeMatch) {
    const val = Number(sizeMatch[1]);
    const unit = sizeMatch[2].toLowerCase();
    if (Number.isFinite(val) && val >= 0) {
      const mult =
        unit === 'gib' || unit === 'gb'
          ? 1024 * 1024 * 1024
          : unit === 'mib' || unit === 'mb'
          ? 1024 * 1024
          : unit === 'kib' || unit === 'kb'
          ? 1024
          : 1;
      sizeBytes = Math.round(val * mult);
    }
  }

  let bitrateBytesPerSec: number | undefined;
  const bitrateMatch = clean.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
  if (bitrateMatch) {
    const kbps = Number(bitrateMatch[1]);
    if (Number.isFinite(kbps) && kbps > 0) {
      bitrateBytesPerSec = (kbps * 1000) / 8;
    }
  }

  let speedMultiplier: number | undefined;
  const speedMatch = clean.match(/speed=\s*([\d.]+)x/i);
  if (speedMatch) {
    const sp = Number(speedMatch[1]);
    if (Number.isFinite(sp) && sp > 0) {
      speedMultiplier = sp;
    }
  }

  if (
    timeSeconds === undefined &&
    sizeBytes === undefined &&
    speedMultiplier === undefined
  ) {
    return null;
  }

  return { timeSeconds, sizeBytes, bitrateBytesPerSec, speedMultiplier };
}

// Pelacak status progres stateful per-job agar bar progres monoton halus (tidak lompat 100% -> 0%),
// kecepatan & ETA ter-smoothing (EMA), serta mendukung multi-stream, HLS fragment, dan trim FFmpeg.
export class DownloadProgressTracker {
  private isTrimmed: boolean;
  private mediaType: 'video' | 'audio';
  private previewEstimatedBytes?: number;
  private targetDurationSec?: number;

  private isMultiStream = false;
  private currentStreamIndex = 1;
  private completedStreamsBytes = 0;
  private currentStreamPeakBytes = 0;
  private lastStreamKind: 'video' | 'audio' | 'both' | 'unknown' = 'unknown';

  private smoothedSpeed?: number;
  private lastSampleAt?: number;
  private lastSampleBytes = 0;
  private highestProgress = 0;

  constructor(job: Pick<Job, 'type' | 'trimStart' | 'trimEnd' | 'estimatedSizeBytes' | 'durationSeconds'>) {
    this.mediaType = job.type;
    this.isTrimmed = Boolean(job.trimStart || job.trimEnd);
    this.previewEstimatedBytes =
      typeof job.estimatedSizeBytes === 'number' && job.estimatedSizeBytes > 0
        ? job.estimatedSizeBytes
        : undefined;
    this.targetDurationSec = computeTargetDurationSeconds(job);
  }

  public initJob(job: Job): void {
    job.status = 'downloading';
    job.stage = this.isTrimmed ? 'trimming' : 'preparing';
    job.stageLabel = this.isTrimmed
      ? 'Menyiapkan pemotongan segmen media...'
      : 'Menghubungkan & menganalisis stream...';
    job.isIndeterminate = true;
    job.progress = 2;
    this.highestProgress = 2;
    job.startedAt = Date.now();
    job.downloadedBytes = 0;
    job.downloadedFormatted = undefined;
    job.speedBytesPerSec = undefined;
    job.speed = undefined;
    job.etaSeconds = undefined;
    job.eta = undefined;
    job.fragmentIndex = undefined;
    job.fragmentCount = undefined;
    job.streamIndex = undefined;
    job.streamTotal = undefined;

    if (this.previewEstimatedBytes) {
      job.totalBytes = this.previewEstimatedBytes;
      job.totalFormatted = `~${formatBytesClean(this.previewEstimatedBytes)}`;
      job.totalIsEstimated = true;
    } else {
      job.totalBytes = undefined;
      job.totalFormatted = undefined;
      job.totalIsEstimated = undefined;
    }
  }

  public applyYtdlpProgress(job: Job, parsed: ParsedYtdlpProgress, nowMs: number = Date.now()): void {
    const streamKind: 'video' | 'audio' | 'both' | 'unknown' =
      parsed.hasVideo && parsed.hasAudio
        ? 'both'
        : parsed.hasVideo
        ? 'video'
        : parsed.hasAudio
        ? 'audio'
        : 'unknown';

    // Deteksi apakah ini unduhan 2 stream terpisah (video-only + audio-only -> merge MP4)
    if (this.mediaType === 'video' && streamKind === 'video') {
      this.isMultiStream = true;
    }

    // Deteksi transisi dari Stream 1 (video) ke Stream 2 (audio)
    if (
      this.isMultiStream &&
      this.lastStreamKind === 'video' &&
      streamKind === 'audio'
    ) {
      this.completedStreamsBytes += this.currentStreamPeakBytes;
      this.currentStreamPeakBytes = 0;
      this.currentStreamIndex = 2;
      this.smoothedSpeed = undefined;
      this.lastSampleAt = undefined;
      this.lastSampleBytes = 0;
    } else if (streamKind !== 'unknown') {
      this.lastStreamKind = streamKind;
    }

    // Update byte terunduh stream aktif
    const streamDownloaded = parsed.downloadedBytes ?? this.currentStreamPeakBytes;
    if (streamDownloaded > this.currentStreamPeakBytes) {
      this.currentStreamPeakBytes = streamDownloaded;
    }

    // Hitung rasio progres stream saat ini (0..1) dari beberapa sumber tepercaya
    let streamRatio: number | undefined;
    const exactStreamTotal = parsed.totalBytes;
    let estimatedStreamTotal = parsed.totalBytesEstimate;

    if (exactStreamTotal && exactStreamTotal > 0) {
      streamRatio = Math.min(1, streamDownloaded / exactStreamTotal);
    } else if (
      parsed.fragmentCount &&
      parsed.fragmentCount > 0 &&
      parsed.fragmentIndex !== undefined
    ) {
      streamRatio = Math.min(1, parsed.fragmentIndex / parsed.fragmentCount);
      if (!estimatedStreamTotal && streamRatio >= 0.05 && streamDownloaded > 0) {
        estimatedStreamTotal = Math.round(streamDownloaded / streamRatio);
      }
    } else if (estimatedStreamTotal && estimatedStreamTotal > 0) {
      streamRatio = Math.min(1, streamDownloaded / estimatedStreamTotal);
    } else if (parsed.percent !== undefined) {
      streamRatio = Math.min(1, parsed.percent / 100);
      if (!estimatedStreamTotal && streamRatio >= 0.05 && streamDownloaded > 0) {
        estimatedStreamTotal = Math.round(streamDownloaded / streamRatio);
      }
    } else if (parsed.status === 'finished') {
      streamRatio = 1;
    }

    if (parsed.status === 'finished') {
      streamRatio = 1;
    }

    // Hitung total ukuran tampilan & apakah estimasi atau pasti (ZERO "N/A")
    const cumulativeDownloaded = this.completedStreamsBytes + streamDownloaded;
    job.downloadedBytes = cumulativeDownloaded;
    job.downloadedFormatted = formatBytesClean(cumulativeDownloaded);

    const effectiveStreamTotal = exactStreamTotal || estimatedStreamTotal;
    if (effectiveStreamTotal && effectiveStreamTotal > 0) {
      const displayTotal = this.completedStreamsBytes + effectiveStreamTotal;
      const isExact = Boolean(exactStreamTotal) && (!this.isMultiStream || this.currentStreamIndex === 2);
      job.totalBytes = Math.max(displayTotal, cumulativeDownloaded);
      job.totalIsEstimated = !isExact;
      job.totalFormatted = isExact
        ? formatBytesClean(job.totalBytes)
        : `~${formatBytesClean(job.totalBytes)}`;
    } else if (this.previewEstimatedBytes && this.previewEstimatedBytes > 0) {
      job.totalBytes = Math.max(this.previewEstimatedBytes, cumulativeDownloaded);
      job.totalIsEstimated = true;
      job.totalFormatted = `~${formatBytesClean(job.totalBytes)}`;
    } else {
      // Tidak ada total yang diketahui -> biarkan undefined (UI tampilkan ukuran terunduh bersih, BUKAN "/ N/A")
      job.totalBytes = undefined;
      job.totalIsEstimated = undefined;
      job.totalFormatted = undefined;
    }

    // Fragment info untuk HLS/m3u8
    if (parsed.fragmentCount && parsed.fragmentCount > 0) {
      job.fragmentCount = Math.round(parsed.fragmentCount);
      job.fragmentIndex = Math.min(
        job.fragmentCount,
        Math.max(1, Math.round(parsed.fragmentIndex ?? 1))
      );
    } else {
      job.fragmentCount = undefined;
      job.fragmentIndex = undefined;
    }

    // Hitung & haluskan kecepatan (EMA) dengan fallback pengukuran mandiri bila yt-dlp tidak memberi speed
    let instantSpeed = parsed.speedBytesPerSec;
    if (!instantSpeed && this.lastSampleAt !== undefined) {
      const dtSec = (nowMs - this.lastSampleAt) / 1000;
      const dBytes = streamDownloaded - this.lastSampleBytes;
      if (dtSec >= 0.35 && dBytes > 0) {
        instantSpeed = dBytes / dtSec;
      }
    }
    if (streamDownloaded > this.lastSampleBytes || this.lastSampleAt === undefined) {
      this.lastSampleAt = nowMs;
      this.lastSampleBytes = streamDownloaded;
    }
    if (instantSpeed && instantSpeed > 0) {
      this.smoothedSpeed =
        this.smoothedSpeed !== undefined
          ? this.smoothedSpeed * 0.65 + instantSpeed * 0.35
          : instantSpeed;
      job.speedBytesPerSec = this.smoothedSpeed;
      job.speed = formatSpeedClean(this.smoothedSpeed);
    }

    // Hitung sisa waktu (ETA) dalam bahasa Indonesia
    let etaSec = parsed.etaSeconds;
    if (
      etaSec === undefined &&
      this.smoothedSpeed &&
      this.smoothedSpeed > 0 &&
      job.totalBytes &&
      job.totalBytes > cumulativeDownloaded
    ) {
      etaSec = (job.totalBytes - cumulativeDownloaded) / this.smoothedSpeed;
    }
    if (etaSec !== undefined) {
      job.etaSeconds = Math.ceil(etaSec);
      job.eta = formatEtaIndonesian(etaSec);
    }

    // Pemetaan persentase keseluruhan secara monoton halus (tidak melompat 100% -> 0%)
    let overallPercent: number | undefined;
    if (streamRatio !== undefined) {
      if (this.mediaType === 'audio') {
        // Audio: unduh 3%..82%, ekstraksi MP3 82%..98%
        overallPercent = 3 + streamRatio * 79;
      } else if (this.isMultiStream) {
        // Video + Audio terpisah: video 3%..78%, audio 78%..92%, merge 92%..99%
        if (this.currentStreamIndex === 1) {
          overallPercent = 3 + streamRatio * 75;
        } else {
          overallPercent = 78 + streamRatio * 14;
        }
      } else {
        // Stream tunggal progresif: 3%..94%
        overallPercent = 3 + streamRatio * 91;
      }
    }

    if (overallPercent !== undefined) {
      const clamped = Math.min(96, Math.max(this.highestProgress, Number(overallPercent.toFixed(1))));
      this.highestProgress = clamped;
      job.progress = clamped;
      job.isIndeterminate = false;
    }

    // Setel tahap & label yang informatif
    job.status = 'downloading';
    if (this.mediaType === 'audio') {
      job.stage = 'downloading_audio';
      job.stageLabel = 'Mengunduh aliran audio...';
      job.streamIndex = 1;
      job.streamTotal = 1;
    } else if (this.isMultiStream) {
      job.streamIndex = this.currentStreamIndex;
      job.streamTotal = 2;
      if (this.currentStreamIndex === 1) {
        job.stage = 'downloading_video';
        job.stageLabel = 'Mengunduh video (Tahap 1/2)...';
      } else {
        job.stage = 'downloading_audio';
        job.stageLabel = 'Mengunduh audio (Tahap 2/2)...';
      }
    } else {
      job.stage = 'downloading_media';
      job.stageLabel = 'Mengunduh media...';
      job.streamIndex = 1;
      job.streamTotal = 1;
    }

    if (parsed.status === 'finished' && this.isMultiStream && this.currentStreamIndex === 1) {
      this.completedStreamsBytes += this.currentStreamPeakBytes;
      this.currentStreamPeakBytes = 0;
      this.currentStreamIndex = 2;
      this.lastStreamKind = 'audio';
      job.stage = 'downloading_audio';
      job.stageLabel = 'Video selesai, menyiapkan aliran audio (Tahap 2/2)...';
      job.eta = undefined;
    }
  }

  public applyFfmpegStderrLine(job: Job, line: string): void {
    const parsed = parseFfmpegStderrLine(line);
    if (!parsed) return;

    const isConvertingMp3 = job.stage === 'converting_audio';
    const isSyncing = job.stage === 'syncing_trim';

    if (parsed.sizeBytes !== undefined && parsed.sizeBytes > 0 && !isSyncing) {
      job.downloadedBytes = parsed.sizeBytes;
      job.downloadedFormatted = formatBytesClean(parsed.sizeBytes);
    }

    let ratio: number | undefined;
    if (parsed.timeSeconds !== undefined && this.targetDurationSec && this.targetDurationSec > 0) {
      ratio = Math.min(1, parsed.timeSeconds / this.targetDurationSec);
    }

    if (ratio !== undefined) {
      let mappedPercent: number;
      if (isConvertingMp3) {
        mappedPercent = 82 + ratio * 16;
      } else if (isSyncing) {
        mappedPercent = 91 + ratio * 7;
      } else {
        // Trim download via FFmpeg: 4%..90%
        mappedPercent = 4 + ratio * 86;
      }
      const clamped = Math.min(98, Math.max(this.highestProgress, Number(mappedPercent.toFixed(1))));
      this.highestProgress = clamped;
      job.progress = clamped;
      job.isIndeterminate = false;

      // Estimasi ukuran total dari rasio durasi potong bila belum ada
      if (parsed.sizeBytes && ratio >= 0.08 && !isSyncing) {
        const projectedTotal = Math.round(parsed.sizeBytes / ratio);
        job.totalBytes = Math.max(projectedTotal, parsed.sizeBytes);
        job.totalIsEstimated = true;
        job.totalFormatted = `~${formatBytesClean(job.totalBytes)}`;
      }
    }

    if (parsed.speedMultiplier && parsed.speedMultiplier > 0) {
      if (parsed.bitrateBytesPerSec && !isSyncing) {
        const effectiveBps = parsed.bitrateBytesPerSec * parsed.speedMultiplier;
        job.speedBytesPerSec = effectiveBps;
        job.speed = `${formatSpeedClean(effectiveBps)} (${parsed.speedMultiplier.toFixed(1)}x)`;
      } else {
        job.speed = `${parsed.speedMultiplier.toFixed(1)}x`;
      }

      if (parsed.timeSeconds !== undefined && this.targetDurationSec && this.targetDurationSec > parsed.timeSeconds) {
        const remainingMediaSec = this.targetDurationSec - parsed.timeSeconds;
        const etaSec = remainingMediaSec / parsed.speedMultiplier;
        job.etaSeconds = Math.ceil(etaSec);
        job.eta = formatEtaIndonesian(etaSec);
      }
    }

    if (this.isTrimmed && !isSyncing && !isConvertingMp3) {
      job.status = 'downloading';
      job.stage = 'trimming';
      job.stageLabel = 'Memotong & mengunduh segmen media...';
    }
  }

  public setStage(job: Job, stage: JobStage, label: string, minProgress?: number): void {
    job.stage = stage;
    job.stageLabel = label;

    const isProcessingStage =
      stage === 'merging' ||
      stage === 'converting_audio' ||
      stage === 'syncing_trim';

    if (isProcessingStage) {
      job.status = 'processing';
      job.isIndeterminate = true;
      job.speed = 'Proses lokal FFmpeg';
      job.eta = 'Hampir selesai...';
    }

    if (minProgress !== undefined && minProgress > this.highestProgress) {
      this.highestProgress = Math.min(99, minProgress);
      job.progress = this.highestProgress;
    }
  }
}
