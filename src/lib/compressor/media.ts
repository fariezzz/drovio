import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { getConfig } from '../config';
import { getMediaTranscodeLimiter } from '../concurrency';
import type { VideoCompressionOptions, AudioCompressionOptions } from './types';

const FFMPEG_TIMEOUT_MS = 15 * 60 * 1000;

export function buildVideoCompressionScaleFilter(
  targetResolution?: 'original' | '1080p' | '720p' | '480p'
): string {
  // Sadar orientasi lanskap vs potret (9:16) dan menjamin dimensi selalu genap untuk libx264 yuv420p
  const scaleMap: Record<string, string> = {
    '1080p': 'scale=trunc(if(gt(iw\\,ih)\\,min(1920\\,iw)\\,min(1080\\,iw))/2)*2:-2',
    '720p': 'scale=trunc(if(gt(iw\\,ih)\\,min(1280\\,iw)\\,min(720\\,iw))/2)*2:-2',
    '480p': 'scale=trunc(if(gt(iw\\,ih)\\,min(854\\,iw)\\,min(480\\,iw))/2)*2:-2',
  };
  if (targetResolution && targetResolution !== 'original' && scaleMap[targetResolution]) {
    return scaleMap[targetResolution];
  }
  return 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
}

export async function compressVideo(
  inputFilePath: string,
  outputDir: string,
  options: VideoCompressionOptions,
  id?: string,
  preferredBaseName?: string
): Promise<{ outputPath: string; outputFilename: string; mimeType: string }> {
  const config = getConfig();
  const baseName =
    preferredBaseName || path.basename(inputFilePath, path.extname(inputFilePath));
  const idSuffix = id ? ` [${id}]` : '';
  const outputFilename = `${baseName}-terkompresi${idSuffix}.mp4`;
  const outputPath = path.join(outputDir, outputFilename);

  let finalPath = outputPath;
  let counter = 1;
  while (fs.existsSync(finalPath)) {
    finalPath = path.join(outputDir, `${baseName}-terkompresi${idSuffix}-${counter}.mp4`);
    counter++;
  }

  const crfMap = {
    low: '23',
    medium: '28',
    high: '32',
  };
  const crf = crfMap[options.level || 'medium'];

  const args: string[] = [
    '-y',
    '-i',
    inputFilePath,
    '-vf',
    buildVideoCompressionScaleFilter(options.targetResolution),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    crf,
    '-preset',
    'fast',
    '-c:a',
    'aac',
    '-b:a',
    options.audioBitrate || '128k',
    '-movflags',
    '+faststart',
    finalPath,
  ];

  const limiter = getMediaTranscodeLimiter();
  return limiter(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(config.ffmpegPath, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        let timedOut = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {}
        }, FFMPEG_TIMEOUT_MS);

        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        child.on('close', (code) => {
          clearTimeout(timeout);
          if (timedOut) {
            try {
              if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
            } catch {}
            return reject(new Error('Kompresi video melebihi batas waktu pemrosesan (15 menit).'));
          }
          if (code === 0 && fs.existsSync(finalPath)) {
            resolve({
              outputPath: finalPath,
              outputFilename: path.basename(finalPath),
              mimeType: 'video/mp4',
            });
          } else {
            reject(new Error(`Kompresi video FFmpeg gagal (kode ${code}): ${stderr.slice(-300)}`));
          }
        });

        child.on('error', (err) => {
          clearTimeout(timeout);
          reject(new Error(`Gagal mengeksekusi FFmpeg: ${err.message}`));
        });
      })
  );
}

export async function compressAudio(
  inputFilePath: string,
  outputDir: string,
  options: AudioCompressionOptions,
  id?: string,
  preferredBaseName?: string
): Promise<{ outputPath: string; outputFilename: string; mimeType: string }> {
  const config = getConfig();
  const baseName =
    preferredBaseName || path.basename(inputFilePath, path.extname(inputFilePath));
  const idSuffix = id ? ` [${id}]` : '';
  const outputFilename = `${baseName}-terkompresi${idSuffix}.mp3`;
  const outputPath = path.join(outputDir, outputFilename);

  let finalPath = outputPath;
  let counter = 1;
  while (fs.existsSync(finalPath)) {
    finalPath = path.join(outputDir, `${baseName}-terkompresi${idSuffix}-${counter}.mp3`);
    counter++;
  }

  const args: string[] = [
    '-y',
    '-i',
    inputFilePath,
    '-c:a',
    'libmp3lame',
    '-b:a',
    options.bitrate || '128k',
    finalPath,
  ];

  const limiter = getMediaTranscodeLimiter();
  return limiter(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(config.ffmpegPath, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        let timedOut = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {}
        }, FFMPEG_TIMEOUT_MS);

        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        child.on('close', (code) => {
          clearTimeout(timeout);
          if (timedOut) {
            try {
              if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
            } catch {}
            return reject(new Error('Kompresi audio melebihi batas waktu pemrosesan (15 menit).'));
          }
          if (code === 0 && fs.existsSync(finalPath)) {
            resolve({
              outputPath: finalPath,
              outputFilename: path.basename(finalPath),
              mimeType: 'audio/mpeg',
            });
          } else {
            reject(new Error(`Kompresi audio FFmpeg gagal (kode ${code}): ${stderr.slice(-300)}`));
          }
        });

        child.on('error', (err) => {
          clearTimeout(timeout);
          reject(new Error(`Gagal mengeksekusi FFmpeg: ${err.message}`));
        });
      })
  );
}
