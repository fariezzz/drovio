import fs from 'fs';
import path from 'path';
import { getConfig } from './config';
import { getJobManager } from './job-queue';
import { formatBytes } from './media-service';
import { cleanSessionCompressedFiles, pruneCompressedResults } from './compressor/service';
import { cleanSessionConvertedFiles, pruneConvertedResults } from './converter/service';

export interface CleanupStatus {
  enabled: boolean;
  retentionMinutes: number; // 0 = nonaktif
  lastRunTime?: number;
  lastRunFormatted?: string;
  totalDeletedFiles: number;
  totalDeletedBytes: number;
  totalDeletedFormatted: string;
}

class CleanupService {
  private retentionMinutes: number;
  private intervalTimer?: NodeJS.Timeout;
  private lastRunTime?: number;
  private totalDeletedFiles = 0;
  private totalDeletedBytes = 0;

  constructor() {
    const config = getConfig();
    this.retentionMinutes = config.autoCleanupMinutes;

    if (typeof setInterval !== 'undefined') {
      this.intervalTimer = setInterval(() => {
        this.runScheduledCleanup();
      }, 60 * 1000);
      if (typeof (this.intervalTimer as unknown as { unref?: () => void }).unref === 'function') {
        (this.intervalTimer as unknown as { unref: () => void }).unref();
      }
    }
  }

  public getStatus(): CleanupStatus {
    return {
      enabled: this.retentionMinutes > 0,
      retentionMinutes: this.retentionMinutes,
      lastRunTime: this.lastRunTime,
      lastRunFormatted: this.lastRunTime
        ? new Date(this.lastRunTime).toLocaleTimeString('id-ID', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        : undefined,
      totalDeletedFiles: this.totalDeletedFiles,
      totalDeletedBytes: this.totalDeletedBytes,
      totalDeletedFormatted: formatBytes(this.totalDeletedBytes),
    };
  }

  public setRetentionMinutes(minutes: number) {
    this.retentionMinutes = Math.max(0, Math.floor(minutes));
  }

  public runScheduledCleanup(): { deletedFiles: number; deletedBytes: number } {
    if (this.retentionMinutes <= 0) {
      return { deletedFiles: 0, deletedBytes: 0 };
    }

    return this.cleanFilesOlderThan(this.retentionMinutes);
  }

  // Bersihkan hasil unduhan, subtitle, kompresi, dan konversi milik sesi peminta saja.
  public cleanNow(sessionId: string): { deletedFiles: number; deletedBytes: number; message: string } {
    const result = this.cleanOwnedFiles(sessionId);

    const message =
      result.deletedFiles > 0
        ? `Berhasil membersihkan ${result.deletedFiles} berkas (${formatBytes(result.deletedBytes)} ruang dibebaskan).`
        : 'Tidak ada berkas milik sesi ini yang dapat dibersihkan.';

    return {
      deletedFiles: result.deletedFiles,
      deletedBytes: result.deletedBytes,
      message,
    };
  }

  private cleanOwnedFiles(sessionId: string): { deletedFiles: number; deletedBytes: number } {
    const filesToDelete = new Set<string>();

    try {
      const jobManager = getJobManager();
      for (const job of jobManager.listJobs({ sessionId, limit: 10000 })) {
        const isActive =
          job.status === 'pending' ||
          job.status === 'downloading' ||
          job.status === 'processing';
        if (!isActive) {
          if (job.outputFilepath) {
            filesToDelete.add(path.resolve(job.outputFilepath));
          }
          if (job.subtitleFilepath) {
            filesToDelete.add(path.resolve(job.subtitleFilepath));
          }
        }
      }
    } catch {}

    let deletedFiles = 0;
    let deletedBytes = 0;
    for (const fullPath of filesToDelete) {
      try {
        if (!fs.existsSync(fullPath)) continue;
        const stats = fs.statSync(fullPath);
        fs.unlinkSync(fullPath);
        deletedFiles++;
        deletedBytes += stats.size;
        this.totalDeletedFiles++;
        this.totalDeletedBytes += stats.size;
      } catch {}
    }

    // Bersihkan juga berkas kompresi dan konversi milik sesi yang sama
    try {
      const compRes = cleanSessionCompressedFiles(sessionId);
      deletedFiles += compRes.deletedFiles;
      deletedBytes += compRes.deletedBytes;
      this.totalDeletedFiles += compRes.deletedFiles;
      this.totalDeletedBytes += compRes.deletedBytes;
    } catch {}

    try {
      const convRes = cleanSessionConvertedFiles(sessionId);
      deletedFiles += convRes.deletedFiles;
      deletedBytes += convRes.deletedBytes;
      this.totalDeletedFiles += convRes.deletedFiles;
      this.totalDeletedBytes += convRes.deletedBytes;
    } catch {}

    // Sinkronkan status keberadaan file milik sesi
    try {
      const jobManager = getJobManager();
      for (const job of jobManager.listJobs({ sessionId, limit: 10000 })) {
        if (job.status === 'completed') {
          if (job.outputFilepath) {
            job.fileExists = fs.existsSync(job.outputFilepath);
          }
          if (job.subtitleFilepath) {
            job.subtitleFileExists = fs.existsSync(job.subtitleFilepath);
          }
        }
      }
    } catch {}

    this.lastRunTime = Date.now();
    return { deletedFiles, deletedBytes };
  }

  public cleanFilesOlderThan(minutes: number): { deletedFiles: number; deletedBytes: number } {
    const config = getConfig();
    const now = Date.now();
    const cutoffTime = now - minutes * 60 * 1000;

    let deletedFiles = 0;
    let deletedBytes = 0;

    const directoriesToScan = [
      config.downloadDir,
      path.join(config.downloadDir, 'compressed'),
      path.join(config.downloadDir, 'converted'),
      path.join(config.downloadDir, 'previews'),
    ];

    for (const dir of directoriesToScan) {
      if (!fs.existsSync(dir)) continue;

      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });

        for (const entry of entries) {
          if (!entry.isFile()) continue;

          if (
            entry.name.startsWith('.') ||
            entry.name.endsWith('.part') ||
            entry.name.endsWith('.ytdl')
          ) {
            continue;
          }

          const fullPath = path.join(dir, entry.name);

          try {
            const stats = fs.statSync(fullPath);
            if (stats.mtimeMs < cutoffTime) {
              const size = stats.size;
              fs.unlinkSync(fullPath);
              deletedFiles++;
              deletedBytes += size;
              this.totalDeletedFiles++;
              this.totalDeletedBytes += size;
            }
          } catch {}
        }
      } catch {}
    }

    this.lastRunTime = now;

    // Sinkronkan status ketersediaan file & pangkas entri memori yang sudah usang
    try {
      const jobManager = getJobManager();
      for (const job of jobManager.listJobs({ limit: 10000 })) {
        if (job.status === 'completed') {
          if (job.outputFilepath) {
            job.fileExists = fs.existsSync(job.outputFilepath);
          }
          if (job.subtitleFilepath) {
            job.subtitleFileExists = fs.existsSync(job.subtitleFilepath);
          }
        }
      }
      jobManager.pruneExpiredJobs();
    } catch {}

    try {
      pruneCompressedResults();
    } catch {}

    try {
      pruneConvertedResults();
    } catch {}

    return { deletedFiles, deletedBytes };
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __cleanupServiceInstance: CleanupService | undefined;
}

export function getCleanupService(): CleanupService {
  if (!global.__cleanupServiceInstance) {
    global.__cleanupServiceInstance = new CleanupService();
  }
  return global.__cleanupServiceInstance;
}
