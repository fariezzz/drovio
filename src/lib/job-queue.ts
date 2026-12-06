import { spawn, ChildProcess, execFile } from 'child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'fs';
import path from 'path';
import { getConfig } from './config';
import { sanitizeWindowsFilename } from './security';
import {
  buildDurationMatchFilter,
  buildVideoFormatSelector,
  formatBytes,
  getPlatformHeadersArgs,
  translateErrorMessage,
} from './media-service';
import type { Job, JobStatus, DownloadRequest, PlatformType } from './types';
import { deletePreviewMedia } from './preview-service';
import { getYoutubeCookiesArgs } from './youtube-cookies';
import { getPotArgs } from './pot-provider';
import {
  DownloadProgressTracker,
  YTDLP_PROGRESS_TEMPLATE,
  parseYtdlpProgressLine,
} from './download-progress';

interface JobRuntime {
  job: Job;
  childProcess?: ChildProcess;
  outputCandidates: Set<string>;
}

export interface ListJobsOptions {
  sessionId?: string;
  limit?: number;
}

class JobManager {
  private jobs: Map<string, JobRuntime> = new Map();
  private isProcessingQueue = false;

  constructor() {
    if (typeof setInterval !== 'undefined') {
      const timer = setInterval(() => this.verifyFilesOnDisk(), 30000);
      if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
    }
  }

  private verifyFilesOnDisk() {
    for (const runtime of this.jobs.values()) {
      if (runtime.job.status === 'completed' && runtime.job.outputFilepath) {
        runtime.job.fileExists = fs.existsSync(runtime.job.outputFilepath);
        if (runtime.job.subtitleFilepath) {
          runtime.job.subtitleFileExists = fs.existsSync(runtime.job.subtitleFilepath);
        }
      }
    }
  }

  public createJob(
    request: DownloadRequest,
    mediaDetails: {
      title: string;
      ownerSessionId: string;
      platform: PlatformType;
      platformName: string;
      thumbnail?: string;
    }
  ): Job {
    const id = `job_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const qualityLabels: Record<string, string> = {
      best: 'Kualitas Terbaik',
      '1080p': '1080p Full HD',
      '720p': '720p HD',
      '480p': '480p SD',
      'mp3-best': 'MP3 Terbaik (~320 kbps)',
      'mp3-256': 'MP3 256 kbps',
      'mp3-192': 'MP3 192 kbps',
      'mp3-128': 'MP3 128 kbps',
    };

    const trimRange =
      request.trimStart && request.trimEnd
        ? `${request.trimStart} - ${request.trimEnd}`
        : request.trimStart
        ? `Mulai ${request.trimStart}`
        : request.trimEnd
        ? `Sampai ${request.trimEnd}`
        : undefined;

    const job: Job = {
      id,
      ownerSessionId: mediaDetails.ownerSessionId,
      url: request.url,
      title: mediaDetails.title,
      platform: mediaDetails.platform,
      platformName: mediaDetails.platformName,
      thumbnail: mediaDetails.thumbnail,
      type: request.type,
      qualityId: request.qualityId,
      qualityLabel: qualityLabels[request.qualityId] || request.qualityId,
      youtubeClient: request.youtubeClient,
      trimStart: request.trimStart,
      trimEnd: request.trimEnd,
      trimRange,
      subtitleLang: request.subtitleLang,
      estimatedSizeBytes: request.estimatedSizeBytes,
      durationSeconds: request.durationSeconds,
      status: 'pending',
      stage: 'queued',
      stageLabel: 'Menunggu antrean...',
      isIndeterminate: true,
      progress: 0,
      createdAt: Date.now(),
    };

    this.jobs.set(id, {
      job,
      outputCandidates: new Set<string>(),
    });

    this.processQueue();
    return job;
  }

  public getJob(id: string): Job | undefined {
    const runtime = this.jobs.get(id);
    if (!runtime) return undefined;

    if (runtime.job.status === 'completed' && runtime.job.outputFilepath) {
      runtime.job.fileExists = fs.existsSync(runtime.job.outputFilepath);
      if (runtime.job.subtitleFilepath) {
        runtime.job.subtitleFileExists = fs.existsSync(runtime.job.subtitleFilepath);
      }
    }

    return runtime.job;
  }

  // Filter kepemilikan sesi SEBELUM pengurutan & slice(limit) agar aktivitas batch
  // pengguna lain tidak menendang riwayat/progres aktif milik sesi ini.
  public listJobs(options: number | ListJobsOptions = 30): Job[] {
    const sessionId = typeof options === 'object' ? options.sessionId : undefined;
    const limit = typeof options === 'number' ? options : options.limit ?? 30;

    const matching: Job[] = [];
    for (const r of this.jobs.values()) {
      if (sessionId && r.job.ownerSessionId !== sessionId) {
        continue;
      }
      if (r.job.status === 'completed' && r.job.outputFilepath) {
        r.job.fileExists = fs.existsSync(r.job.outputFilepath);
        if (r.job.subtitleFilepath) {
          r.job.subtitleFileExists = fs.existsSync(r.job.subtitleFilepath);
        }
      }
      matching.push(r.job);
    }

    matching.sort((a, b) => b.createdAt - a.createdAt);
    return matching.slice(0, limit);
  }

  // Temukan berkas lokal di downloads/ yang benar-benar dimiliki oleh sesi tertentu
  public getOwnedCompletedJobByFilename(sessionId: string, filename: string): Job | undefined {
    const targetName = path.basename(filename);
    for (const runtime of this.jobs.values()) {
      const { job } = runtime;
      if (job.ownerSessionId !== sessionId || job.status !== 'completed') continue;
      if (job.outputFilename && path.basename(job.outputFilename) === targetName) {
        return job;
      }
    }
    return undefined;
  }

  // Pangkas entri memori lama yang sudah selesai/gagal/dibatalkan dan berkasnya tidak ada di disk
  public pruneExpiredJobs(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
    const now = Date.now();
    let pruned = 0;

    for (const [id, runtime] of this.jobs.entries()) {
      const { job } = runtime;
      const isTerminal =
        job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
      if (!isTerminal) continue;

      const refTime = job.completedAt || job.createdAt;
      if (now - refTime < maxAgeMs) continue;

      const mediaExists = job.outputFilepath ? fs.existsSync(job.outputFilepath) : false;
      const subExists = job.subtitleFilepath ? fs.existsSync(job.subtitleFilepath) : false;
      if (!mediaExists && !subExists) {
        this.jobs.delete(id);
        pruned++;
      }
    }

    return pruned;
  }

  public cancelJob(id: string): { success: boolean; message: string } {
    const runtime = this.jobs.get(id);
    if (!runtime) {
      return { success: false, message: 'Pekerjaan tidak ditemukan.' };
    }

    if (runtime.job.status === 'completed') {
      return { success: false, message: 'Pekerjaan telah selesai dan tidak dapat dibatalkan.' };
    }

    if (runtime.job.status === 'cancelled') {
      return { success: true, message: 'Pekerjaan sudah dibatalkan sebelumnya.' };
    }

    runtime.job.status = 'cancelled';
    runtime.job.stage = 'cancelled';
    runtime.job.stageLabel = 'Dibatalkan';
    runtime.job.isIndeterminate = false;
    runtime.job.errorMessage = 'Pekerjaan dibatalkan oleh pengguna.';

    if (runtime.childProcess && !runtime.childProcess.killed) {
      this.killProcessTree(runtime.childProcess);
    }

    this.cleanupPartialFiles(runtime);
    this.processQueue();

    return { success: true, message: 'Pekerjaan berhasil dibatalkan.' };
  }

  private killProcessTree(child: ChildProcess) {
    if (!child.pid) return;

    if (process.platform === 'win32') {
      try {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    } else {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }

  private cleanupPartialFiles(runtime: JobRuntime) {
    try {
      for (const filepath of runtime.outputCandidates) {
        for (const candidate of [filepath, `${filepath}.part`, `${filepath}.ytdl`]) {
          if (fs.existsSync(candidate)) {
            try {
              fs.unlinkSync(candidate);
            } catch {}
          }
        }
      }
    } catch {}
  }

  private resetRuntimeForRetry(runtime: JobRuntime) {
    this.cleanupPartialFiles(runtime);
    runtime.outputCandidates.clear();
    runtime.job.progress = 0;
    runtime.job.isIndeterminate = true;
    runtime.job.downloadedBytes = undefined;
    runtime.job.totalBytes = undefined;
    runtime.job.totalIsEstimated = undefined;
    runtime.job.downloadedFormatted = undefined;
    runtime.job.totalFormatted = undefined;
    runtime.job.speedBytesPerSec = undefined;
    runtime.job.speed = undefined;
    runtime.job.etaSeconds = undefined;
    runtime.job.eta = undefined;
    runtime.job.fragmentIndex = undefined;
    runtime.job.fragmentCount = undefined;
    runtime.job.streamIndex = undefined;
    runtime.job.streamTotal = undefined;
  }

  private async processQueue() {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    try {
      const config = getConfig();

      let activeCount = 0;
      for (const runtime of this.jobs.values()) {
        if (runtime.job.status === 'downloading' || runtime.job.status === 'processing') {
          activeCount++;
        }
      }

      for (const runtime of this.jobs.values()) {
        if (activeCount >= config.maxConcurrentDownloads) {
          break;
        }

        if (runtime.job.status === 'pending') {
          activeCount++;
          this.executeDownload(runtime);
        }
      }
    } finally {
      this.isProcessingQueue = false;
    }
  }

  private executeDownload(runtime: JobRuntime) {
    const { job } = runtime;
    const config = getConfig();
    const tracker = new DownloadProgressTracker(job);
    tracker.initJob(job);

    const args: string[] = [
      '--newline',
      '--progress',
      '--progress-delta',
      '0.25',
      '--no-playlist',
      '--no-warnings',
      '--progress-template',
      YTDLP_PROGRESS_TEMPLATE,
    ];

    if (config.ytdlpNoCheckCertificates) {
      args.push('--no-check-certificates');
    }

    if (config.ffmpegPath) {
      args.push('--ffmpeg-location', config.ffmpegPath);
    }

    // Terapkan batas durasi maksimal pada engine juga (bila tidak sedang trim).
    // Pakai buildDurationMatchFilter: bentuk lama `duration <= X | !duration`
    // membuat yt-dlp gagal total (lihat komentar di fungsi itu).
    if (config.maxDurationMinutes > 0 && !job.trimStart && !job.trimEnd) {
      args.push('--match-filter', buildDurationMatchFilter(config.maxDurationMinutes));
    }

    if (job.youtubeClient === 'android') {
      args.push('--extractor-args', 'youtube:player_client=android');
    }

    if (
      job.youtubeClient !== 'android' &&
      (job.platform === 'youtube' || job.url.includes('youtube.com') || job.url.includes('youtu.be'))
    ) {
      args.push(...getYoutubeCookiesArgs());
      args.push(...getPotArgs());
    }

    args.push(...getPlatformHeadersArgs(job.url, job.platform));

    if (job.type === 'video') {
      args.push('-f', buildVideoFormatSelector(job.qualityId));
      args.push('--merge-output-format', 'mp4');

      if (job.subtitleLang && job.subtitleLang !== 'none') {
        args.push(
          '--sub-langs',
          job.subtitleLang,
          '--write-subs',
          '--write-auto-subs',
          '--embed-subs',
          '--sub-format',
          'srt/vtt/best',
          '--sleep-subtitles',
          '1',
          '--no-abort-on-error'
        );
      }
    } else {
      args.push('-x', '--audio-format', 'mp3');
      if (job.qualityId === 'mp3-256') {
        args.push('--audio-quality', '256K');
      } else if (job.qualityId === 'mp3-192') {
        args.push('--audio-quality', '192K');
      } else if (job.qualityId === 'mp3-128') {
        args.push('--audio-quality', '128K');
      } else {
        args.push('--audio-quality', '0');
      }
    }

    if (job.trimStart || job.trimEnd) {
      const startSec = job.trimStart || '00:00:00';
      const endSec = job.trimEnd || 'inf';
      args.push('--download-sections', `*${startSec}-${endSec}`);
      args.push('--force-keyframes-at-cuts');
      args.push('--postprocessor-args', 'ffmpeg:-avoid_negative_ts make_zero -async 1');
      args.push('--downloader-args', 'ffmpeg:-avoid_negative_ts make_zero');
    }

    const safeTitle = sanitizeWindowsFilename(job.title, 'media').replace(/%/g, '');
    const outputPattern = path.join(config.downloadDir, `${safeTitle} [${job.id}].%(ext)s`);
    args.push('-o', outputPattern);
    args.push('--', job.url);

    let child: ChildProcess;
    try {
      child = spawn(config.ytdlpPath, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      runtime.childProcess = child;
    } catch (err: unknown) {
      const error = err as Error;
      job.status = 'failed';
      job.errorMessage = `Gagal menjalankan yt-dlp: ${error.message}`;
      this.processQueue();
      return;
    }

    let stderrBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutRemainder = '';
    const stderrDecoder = new StringDecoder('utf8');
    let stderrRemainder = '';

    const handleStdoutLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      const parsedProgress = parseYtdlpProgressLine(trimmed);
      if (parsedProgress) {
        tracker.applyYtdlpProgress(job, parsedProgress);
        return;
      }

      const destMatch = trimmed.match(/Destination:\s*(.+)$/i);
      if (destMatch && destMatch[1]) {
        const recorded = destMatch[1].trim().replace(/^["']|["']$/g, '');
        runtime.outputCandidates.add(recorded);
      }

      if (trimmed.includes('Writing video subtitles') || trimmed.includes('Writing subtitles')) {
        tracker.setStage(job, 'downloading_subtitle', 'Mengunduh berkas subtitle...');
      }

      const mergeMatch = trimmed.match(/Merging formats into\s*["']?([^"']+)["']?/i);
      if (mergeMatch && mergeMatch[1]) {
        const recorded = mergeMatch[1].trim();
        runtime.outputCandidates.add(recorded);
        tracker.setStage(job, 'merging', 'Menggabungkan video & audio ke MP4...', 92);
      }

      if (trimmed.includes('[ExtractAudio]')) {
        tracker.setStage(job, 'converting_audio', 'Mengonversi audio ke MP3...', 84);
      }

      if (trimmed.includes('[EmbedSubtitle]')) {
        tracker.setStage(job, 'merging', 'Menyematkan subtitle ke video...', 95);
      }

      if (trimmed.includes('[Fixup')) {
        tracker.setStage(job, 'merging', 'Merapikan kontainer media...', 94);
      }
    };

    let lastActivityAt = Date.now();
    let stallTimedOut = false;
    const stallTimer = setInterval(() => {
      if (Date.now() - lastActivityAt > 10 * 60 * 1000) {
        stallTimedOut = true;
        try {
          this.killProcessTree(child);
        } catch {}
        clearInterval(stallTimer);
      }
    }, 30 * 1000);
    if (typeof (stallTimer as unknown as { unref?: () => void }).unref === 'function') {
      (stallTimer as unknown as { unref: () => void }).unref();
    }

    child.stdout?.on('data', (data: Buffer) => {
      lastActivityAt = Date.now();
      const text = stdoutRemainder + stdoutDecoder.write(data);
      const lines = text.split(/\r?\n/);
      stdoutRemainder = lines.pop() || '';
      for (const line of lines) {
        handleStdoutLine(line);
      }
    });

    child.stderr?.on('data', (data: Buffer) => {
      lastActivityAt = Date.now();
      const decoded = stderrDecoder.write(data);
      stderrBuffer += decoded;
      // FFmpeg mengirim progres trim/ekstraksi via stderr dengan pemisah \r maupun \n
      const combined = stderrRemainder + decoded;
      const lines = combined.split(/[\r\n]+/);
      stderrRemainder = /[\r\n]$/.test(combined) ? '' : lines.pop() || '';
      for (const line of lines) {
        tracker.applyFfmpegStderrLine(job, line);
      }
    });

    child.on('close', async (code) => {
      clearInterval(stallTimer);
      const trailing = stdoutRemainder + stdoutDecoder.end();
      if (trailing.trim()) {
        handleStdoutLine(trailing);
      }
      const trailingErr = stderrRemainder + stderrDecoder.end();
      if (trailingErr.trim()) {
        stderrBuffer += trailingErr;
        tracker.applyFfmpegStderrLine(job, trailingErr);
      }

      if ((job.status as JobStatus) === 'cancelled') {
        this.cleanupPartialFiles(runtime);
        this.processQueue();
        return;
      }

      if (stallTimedOut) {
        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = 'Unduhan terhenti (timeout)';
        job.isIndeterminate = false;
        job.errorMessage = 'Unduhan macet (tidak ada progres selama 10 menit) dan dihentikan. Coba lagi nanti.';
        this.cleanupPartialFiles(runtime);
        this.processQueue();
        return;
      }

      if (code === 0) {
        let finalFile = this.resolveFinalOutputFile(runtime, safeTitle);

        if (finalFile && fs.existsSync(finalFile)) {
          if ((job.trimStart || job.trimEnd) && config.ffmpegPath && job.type === 'video') {
            tracker.setStage(job, 'syncing_trim', 'Menyelaraskan sinkronisasi audio-video...', 92);
            try {
              finalFile = await this.resyncAudioVideoIfNecessary(runtime, config.ffmpegPath, finalFile, tracker);
            } catch {
              // Gunakan file asli jika sinkronisasi sekunder gagal
            }

            // Tutup race condition: bila pengguna membatalkan selama resync berjalan,
            // jangan pernah menimpa status 'cancelled' menjadi 'completed'.
            if ((job.status as JobStatus) === 'cancelled') {
              this.cleanupPartialFiles(runtime);
              try {
                if (fs.existsSync(finalFile)) fs.unlinkSync(finalFile);
              } catch {}
              this.processQueue();
              return;
            }
          }

          const stats = fs.statSync(finalFile);
          job.status = 'completed';
          job.stage = 'completed';
          job.stageLabel = 'Selesai';
          job.isIndeterminate = false;
          job.progress = 100;
          job.completedAt = Date.now();
          job.outputFilepath = finalFile;
          job.outputFilename = path.basename(finalFile);
          job.outputSize = stats.size;
          job.outputSizeFormatted = formatBytes(stats.size);
          job.downloadedBytes = stats.size;
          job.totalBytes = stats.size;
          job.downloadedFormatted = job.outputSizeFormatted;
          job.totalFormatted = job.outputSizeFormatted;
          job.totalIsEstimated = false;
          job.speed = undefined;
          job.eta = undefined;
          job.fileExists = true;

          if (job.subtitleLang && job.subtitleLang !== 'none') {
            const subtitleFile = this.resolveSubtitleFile(runtime);
            if (subtitleFile) {
              const subStats = fs.statSync(subtitleFile);
              job.subtitleFilepath = subtitleFile;
              job.subtitleFilename = path.basename(subtitleFile);
              job.subtitleFileSize = subStats.size;
              job.subtitleFileSizeFormatted = formatBytes(subStats.size);
              job.subtitleFileExists = true;
            }
          }
          deletePreviewMedia(job.url);
        } else {
          job.status = 'failed';
          job.errorMessage = 'Proses selesai tetapi file keluaran tidak ditemukan di direktori unduhan.';
        }
      } else {
        const isYoutube =
          job.platform === 'youtube' ||
          job.url.includes('youtube.com') ||
          job.url.includes('youtu.be');
        const lowerStderr = stderrBuffer.toLowerCase();
        const isBotFailure =
          lowerStderr.includes('sign in to confirm') ||
          lowerStderr.includes('login required') ||
          lowerStderr.includes('requested format is not available') ||
          lowerStderr.includes('this video is unavailable');
        if (isYoutube && job.youtubeClient !== 'android' && isBotFailure) {
          job.youtubeClient = 'android';
          this.resetRuntimeForRetry(runtime);
          this.executeDownload(runtime);
          return;
        }

        const isSubtitleRateLimit =
          Boolean(job.subtitleLang) &&
          stderrBuffer.split(/\r?\n/).some((line) => {
            const l = line.toLowerCase();
            const mentionsSubtitle = l.includes('subtitle') || l.includes('timedtext');
            const isFailure =
              l.includes('error') ||
              l.includes('failed') ||
              l.includes('429') ||
              l.includes('too many requests') ||
              l.includes('unable to download');
            return mentionsSubtitle && isFailure;
          });

        if (isSubtitleRateLimit) {
          job.subtitleLang = undefined;
          this.resetRuntimeForRetry(runtime);
          this.executeDownload(runtime);
          return;
        }

        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = 'Gagal mengunduh';
        job.isIndeterminate = false;
        job.errorMessage = translateErrorMessage(stderrBuffer || `Proses unduhan keluar dengan kode error ${code}.`);
        this.cleanupPartialFiles(runtime);
      }

      this.processQueue();
    });

    child.on('error', (err) => {
      clearInterval(stallTimer);
      if (job.status !== 'cancelled') {
        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = 'Kesalahan sistem';
        job.isIndeterminate = false;
        job.errorMessage = `Kesalahan sistem proses: ${err.message}`;
        this.cleanupPartialFiles(runtime);
        this.processQueue();
      }
    });
  }

  private resolveFinalOutputFile(runtime: JobRuntime, _safeTitle: string): string | null {
    const config = getConfig();
    const { job } = runtime;

    const isSubtitleOrAux = (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      return [
        '.vtt',
        '.srt',
        '.ass',
        '.lrc',
        '.sub',
        '.sbv',
        '.json',
        '.xml',
        '.jpg',
        '.png',
        '.webp',
        '.part',
        '.ytdl',
      ].includes(ext);
    };

    const isTargetMedia = (filePath: string, type: 'video' | 'audio') => {
      const ext = path.extname(filePath).toLowerCase();
      if (type === 'video') {
        return ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.ts'].includes(ext);
      }
      return ['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.opus', '.aac'].includes(ext);
    };

    const candidatesList = Array.from(runtime.outputCandidates);

    for (const cand of candidatesList.slice().reverse()) {
      if (fs.existsSync(cand) && isTargetMedia(cand, job.type)) {
        try {
          const stats = fs.statSync(cand);
          if (stats.size > 0) {
            return cand;
          }
        } catch {}
      }
    }

    try {
      const files = fs.readdirSync(config.downloadDir);
      for (const file of files) {
        if (file.includes(runtime.job.id) && isTargetMedia(file, job.type)) {
          const full = path.join(config.downloadDir, file);
          const stats = fs.statSync(full);
          if (stats.size > 0) {
            return full;
          }
        }
      }

      for (const cand of candidatesList.slice().reverse()) {
        if (fs.existsSync(cand) && !isSubtitleOrAux(cand)) {
          const stats = fs.statSync(cand);
          if (stats.size > 0) {
            return cand;
          }
        }
      }
    } catch {}

    return null;
  }

  private resolveSubtitleFile(runtime: JobRuntime): string | null {
    const config = getConfig();
    const subtitleExts = ['.srt', '.vtt', '.ass', '.ssa', '.sbv', '.lrc', '.sub'];
    const rank = (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      const idx = subtitleExts.indexOf(ext);
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    const isValid = (filePath: string) => {
      try {
        return (
          fs.existsSync(filePath) &&
          fs.statSync(filePath).size > 0 &&
          rank(filePath) !== Number.MAX_SAFE_INTEGER
        );
      } catch {
        return false;
      }
    };

    const found: string[] = [];

    for (const cand of runtime.outputCandidates) {
      if (isValid(cand)) found.push(cand);
    }

    try {
      const files = fs.readdirSync(config.downloadDir);
      for (const file of files) {
        if (!file.includes(runtime.job.id)) continue;
        const full = path.join(config.downloadDir, file);
        if (isValid(full) && !found.includes(full)) found.push(full);
      }
    } catch {}

    if (found.length === 0) return null;
    found.sort((a, b) => rank(a) - rank(b));
    return found[0];
  }

  // Normalisasi timestamp PTS pasca-pemotongan sambil mempertahankan trek subtitle tertanam (-map 0:s?)
  private async resyncAudioVideoIfNecessary(
    runtime: JobRuntime,
    ffmpegPath: string,
    filePath: string,
    tracker?: DownloadProgressTracker
  ): Promise<string> {
    return new Promise((resolve) => {
      const ext = path.extname(filePath);
      const dir = path.dirname(filePath);
      const base = path.basename(filePath, ext);
      const syncedPath = path.join(dir, `${base}_synced${ext}`);
      runtime.outputCandidates.add(syncedPath);

      const ffmpegArgs = [
        '-y',
        '-i',
        filePath,
        '-map',
        '0:v:0',
        '-map',
        '0:a?',
        '-map',
        '0:s?',
        '-c',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        syncedPath,
      ];

      const proc = spawn(ffmpegPath, ffmpegArgs, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
      runtime.childProcess = proc;

      if (tracker) {
        proc.stderr?.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString().split(/[\r\n]+/)) {
            tracker.applyFfmpegStderrLine(runtime.job, line);
          }
        });
      }

      proc.on('close', (procCode) => {
        if ((runtime.job.status as JobStatus) === 'cancelled') {
          if (fs.existsSync(syncedPath)) {
            try {
              fs.unlinkSync(syncedPath);
            } catch {}
          }
          return resolve(filePath);
        }
        if (procCode === 0 && fs.existsSync(syncedPath)) {
          try {
            const stats = fs.statSync(syncedPath);
            if (stats.size > 0) {
              fs.unlinkSync(filePath);
              fs.renameSync(syncedPath, filePath);
              return resolve(filePath);
            }
          } catch {}
        }
        if (fs.existsSync(syncedPath)) {
          try {
            fs.unlinkSync(syncedPath);
          } catch {}
        }
        resolve(filePath);
      });

      proc.on('error', () => {
        resolve(filePath);
      });
    });
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __jobManagerInstance: JobManager | undefined;
}

export function getJobManager(): JobManager {
  if (!global.__jobManagerInstance) {
    global.__jobManagerInstance = new JobManager();
  }
  return global.__jobManagerInstance;
}
