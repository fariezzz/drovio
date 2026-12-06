import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, ChildProcess } from 'child_process';
import { getConfig } from './config';
import { validateAndSanitizeUrl, checkHostResolvesPublic, detectPlatform } from './security';
import { getYoutubeCookiesArgs } from './youtube-cookies';
import { getPotArgs } from './pot-provider';
import { getPlatformHeadersArgs } from './media-service';

interface PreviewTask {
  promise: Promise<string>;
  startTime: number;
}

const activePreviewTasks = new Map<string, PreviewTask>();

export function getPreviewDir(): string {
  const config = getConfig();
  const dir = path.join(config.downloadDir, 'previews');
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}
  }
  return dir;
}

export function getPreviewFilePath(url: string): string {
  const hash = crypto.createHash('md5').update(url).digest('hex');
  return path.join(getPreviewDir(), `${hash}.mp4`);
}

export async function ensurePreviewMedia(
  url: string
): Promise<{ ready: boolean; filePath?: string; streamUrl: string; error?: string }> {
  const validation = validateAndSanitizeUrl(url);
  if (!validation.valid || !validation.url) {
    return {
      ready: false,
      streamUrl: '',
      error: validation.error || 'URL tidak valid',
    };
  }

  const safeUrl = validation.url;

  const dnsCheck = await checkHostResolvesPublic(new URL(safeUrl).hostname);
  if (!dnsCheck.ok) {
    return { ready: false, streamUrl: '', error: dnsCheck.error || 'Domain ditolak demi keamanan.' };
  }

  const filePath = getPreviewFilePath(safeUrl);
  const streamUrl = `/api/media/stream?url=${encodeURIComponent(safeUrl)}`;

  if (fs.existsSync(filePath)) {
    try {
      const stats = fs.statSync(filePath);
      if (stats.size > 1024) {
        return { ready: true, filePath, streamUrl };
      }
    } catch {}
  }

  const existingTask = activePreviewTasks.get(safeUrl);
  if (existingTask) {
    try {
      await existingTask.promise;
      if (fs.existsSync(filePath)) {
        return { ready: true, filePath, streamUrl };
      }
    } catch (err: unknown) {
      const error = err as Error;
      return { ready: false, streamUrl, error: error.message };
    }
  }

  const config = getConfig();
  const platformInfo = detectPlatform(safeUrl);
  const isYoutube = platformInfo.platform === 'youtube';
  const isBotError = (msg: string): boolean => {
    const l = (msg || '').toLowerCase();
    return (
      l.includes('sign in') ||
      l.includes('not a bot') ||
      l.includes('cookies') ||
      l.includes('login required') ||
      l.includes('requested format is not available') ||
      l.includes('video is unavailable')
    );
  };

  const runPreviewAttempt = (useAndroid: boolean) =>
    new Promise<string>((resolve, reject) => {
      const args: string[] = [
        '--newline',
        '--no-playlist',
        '--no-warnings',
        '-f',
        '18/bv*[aspect_ratio<1][width<=360]+ba/bv*[height<=360]+ba/b[aspect_ratio<1][width<=360]/b[height<=360]/best',
        '--merge-output-format',
        'mp4',
        '-o',
        filePath,
      ];

      if (useAndroid) {
        args.push('--extractor-args', 'youtube:player_client=android');
      }

      if (isYoutube && !useAndroid) {
        args.push(...getYoutubeCookiesArgs());
        args.push(...getPotArgs());
      }

      if (config.ytdlpNoCheckCertificates) {
        args.push('--no-check-certificates');
      }

      if (config.ffmpegPath) {
        args.push('--ffmpeg-location', config.ffmpegPath);
      }

      args.push(...getPlatformHeadersArgs(safeUrl, platformInfo.platform));
      args.push('--', safeUrl);

      let child: ChildProcess;
      try {
        child = spawn(config.ytdlpPath, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        const error = err as Error;
        return reject(new Error(`Gagal memulai pemrosesan preview: ${error.message}`));
      }

      let stderr = '';
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 90000);

      child.stderr?.on('data', (d) => {
        stderr += d.toString();
      });

      child.on('close', (code) => {
        clearTimeout(timeout);
        if (timedOut) {
          return reject(new Error('Waktu penyiapan pratinjau video habis (timeout).'));
        }
        if (code === 0 && fs.existsSync(filePath)) {
          try {
            const stats = fs.statSync(filePath);
            if (stats.size > 0) {
              return resolve(filePath);
            }
          } catch {}
        }
        reject(new Error(stderr.slice(0, 2000) || `Pembuatan preview gagal dengan kode ${code}`));
      });

      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

  const taskPromise = (async () => {
    try {
      return await runPreviewAttempt(false);
    } catch (err: unknown) {
      const error = err as Error;
      if (isYoutube && isBotError(error.message)) {
        return await runPreviewAttempt(true);
      }
      throw err;
    }
  })();

  activePreviewTasks.set(safeUrl, { promise: taskPromise, startTime: Date.now() });

  try {
    await taskPromise;
    return { ready: true, filePath, streamUrl };
  } catch (err: unknown) {
    const error = err as Error;
    return { ready: false, streamUrl, error: error.message };
  } finally {
    if (activePreviewTasks.get(safeUrl)?.promise === taskPromise) {
      activePreviewTasks.delete(safeUrl);
    }
  }
}

export function deletePreviewMedia(url: string): boolean {
  try {
    const filePath = getPreviewFilePath(url);
    activePreviewTasks.delete(url);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {}
  return false;
}
