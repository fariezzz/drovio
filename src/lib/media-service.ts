import { spawn, execFile } from 'child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import { getConfig } from './config';
import { validateAndSanitizeUrl, detectPlatform, checkHostResolvesPublic } from './security';
import type { MediaPreview, PlatformType, QualityOption, SystemHealth } from './types';
import { getYoutubeCookiesArgs } from './youtube-cookies';
import { getPotArgs } from './pot-provider';

const execFileAsync = promisify(execFile);

// Header khusus platform untuk menghindari blokir CDN HTTP 403 secara konsisten
// di seluruh jalur (preview metadata, stream pratinjau trimmer, maupun unduhan utama).
export function getPlatformHeadersArgs(url: string, platform?: PlatformType): string[] {
  const args: string[] = [];
  if (platform === 'tiktok' || url.includes('tiktok.com')) {
    args.push('--add-header', 'Referer:https://www.tiktok.com/');
    args.push(
      '--add-header',
      'User-Agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
  } else if (platform === 'instagram' || url.includes('instagram.com')) {
    args.push('--add-header', 'Referer:https://www.instagram.com/');
  } else if (
    platform === 'twitter' ||
    url.includes('twitter.com') ||
    url.includes('x.com')
  ) {
    args.push('--add-header', 'Referer:https://twitter.com/');
  }
  return args;
}

// Cek apakah dimensi video (lanskap, potret 9:16, ultrawide, maupun persegi)
// berada di dalam batas resolusi target berdasarkan sisi pendek (min(width, height)).
export function fitsResolutionCap(
  width: number | undefined,
  height: number | undefined,
  targetShortSide: number,
  allowUnknown = false
): boolean {
  const w = typeof width === 'number' && width > 0 ? width : 0;
  const h = typeof height === 'number' && height > 0 ? height : 0;
  if (w === 0 && h === 0) return allowUnknown;
  if (w === 0) return h <= targetShortSide;
  if (h === 0) return w <= targetShortSide;
  return Math.min(w, h) <= targetShortSide;
}

// Bangun selector format yt-dlp yang mendukung video lanskap maupun potret (Shorts/Reels/TikTok)
// sekaligus membatasi video 4K ke 1080p pada pilihan 'best' dan tetap mengizinkan direct .mp4
// yang tidak memiliki metadata dimensi (height=None).
// Batas durasi maksimal untuk argumen --match-filter yt-dlp.
// Perbaikan 2026-12-06: sebelumnya filter ditulis
// `duration <= 10800 | !duration`, dengan maksud "atau durasi tidak
// diketahui". Ternyata --match-filter yt-dlp TIDAK punya operator OR `|`
// (di dalamnya `&` berarti AND, dan antar --match-filter berarti OR).
// Akibatnya seluruh `10800 | !duration` dibaca sebagai SATU nilai
// perbandingan berupa string, lalu yt-dlp mengevaluasi
// `276 <= "10800 | !duration"` dan gagal dengan
// "'<=' not supported between instances of 'int' and 'str'" — semua
// unduhan video gagal sejak commit hardening. Bentuk yang benar adalah
// `duration <=? 10800`: tanda `?` tepat setelah operator adalah
// operator none-inclusive bawaan yt-dlp, jadi filter lolos kalau
// durasi tidak diketahui (misal live stream), dan tetap menolak kalau
// durasi melebihi batas.
export function buildDurationMatchFilter(maxDurationMinutes: number): string {
  return `duration <=? ${maxDurationMinutes * 60}`;
}

export function buildVideoFormatSelector(qualityId: string): string {
  if (qualityId === '1080p') {
    return 'bv*[aspect_ratio<1][width<=1080]+ba/bv*[height<=1080]+ba/b[aspect_ratio<1][width<=1080]/b[height<=1080]';
  }
  if (qualityId === '720p') {
    return 'bv*[aspect_ratio<1][width<=720]+ba/bv*[height<=720]+ba/b[aspect_ratio<1][width<=720]/b[height<=720]';
  }
  if (qualityId === '480p') {
    return 'bv*[aspect_ratio<1][width<=480]+ba/bv*[height<=480]+ba/b[aspect_ratio<1][width<=480]/b[height<=480]';
  }
  // Default 'best' (Otomatis maks 1080p, sadar orientasi potret, plus fallback <=?1080 untuk direct MP4 tanpa dimensi)
  return 'bv*[aspect_ratio<1][width<=1080]+ba/bv*[height<=1080]+ba/b[aspect_ratio<1][width<=1080]/b[height<=1080]/bv*[height<=?1080]+ba/b[height<=?1080]';
}

// Format detik menjadi jam:menit:detik atau menit:detik
export function formatDuration(seconds?: number): string {
  if (!seconds || isNaN(seconds) || seconds <= 0) {
    return '00:00';
  }
  const s = Math.floor(seconds);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;

  if (hrs > 0) {
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

// Format bytes ke ukuran yang mudah dibaca (KB, MB, GB)
export function formatBytes(bytes?: number): string {
  if (!bytes || isNaN(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

// Terjemahkan pesan error yt-dlp ke pesan bahasa Indonesia yang ramah pengguna
export function translateErrorMessage(rawError: string): string {
  const lower = rawError.toLowerCase();

  if (lower.includes('private video') || lower.includes('this video is private')) {
    return 'Media ini bersifat pribadi (private) dan tidak dapat diakses tanpa otentikasi.';
  }
  if (lower.includes('login required') || lower.includes('sign in to confirm')) {
    return 'Konten memerlukan login atau verifikasi usia dari platform sumber.';
  }
  // Perbaikan 2026-11-23 (ditulis ulang 2026-12-06 setelah discard+pull):
  // pembatasan wilayah (geo-block) harus dibedakan dari video yang
  // dihapus, karena pesannya beda total. Sebelumnya kalimat 'not
  // available in your country' jatuh ke cabang 'not available' di
  // bawah dan dilaporkan seolah video sudah dihapus, padahal videonya
  // ada, hanya tidak diizinkan di negara tempat server Drovio berada
  // (Amerika Serikat, IP egress Fastly New York). Video 0w5uKXoc3H0
  // contohnya: tersedia di Indonesia dan Asia Tenggara lain, tidak
  // di Amerika Serikat.
  if (lower.includes('not available in your country') || lower.includes('not made this video available')) {
    return 'Video ini dibatasi wilayah oleh pengunggahnya dan tidak tersedia di negara tempat server Drovio berada (Amerika Serikat). Videonya tersedia di Indonesia dan sejumlah negara Asia Tenggara lain, jadi unduh dari perangkat di Indonesia, atau pakai Virtual Private Network (VPN)/proxy dengan lokasi di negara yang diizinkan.';
  }
  if (lower.includes('video unavailable') || lower.includes('not available')) {
    return 'Media tidak tersedia atau telah dihapus oleh pengunggah.';
  }
  if (lower.includes('unsupported url') || lower.includes('no suitable extractor')) {
    return 'Tautan URL tidak didukung oleh mesin ekstraksi atau formatnya tidak dikenali.';
  }
  if (lower.includes('requested format is not available') || lower.includes('format is not available')) {
    return 'Tidak ada format video di bawah batas resolusi yang dipilih untuk media ini. Coba pilih "Kualitas Terbaik" atau resolusi yang lebih tinggi.';
  }
  if (lower.includes('does not pass filter') && lower.includes('duration')) {
    return 'Durasi media melampaui batas maksimal yang diizinkan oleh konfigurasi server.';
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return 'Koneksi ke situs sumber melebihi batas waktu (timeout). Coba beberapa saat lagi.';
  }
  if (lower.includes('403: forbidden') || lower.includes('http error 403')) {
    return 'Akses ditolak (HTTP 403) oleh platform sumber. Video mungkin dibatasi privasi (friends-only), dibatasi wilayah, atau CDN platform membatasi akses unduhan langsung.';
  }
  if (lower.includes('404: not found') || lower.includes('http error 404')) {
    return 'Halaman media tidak ditemukan (HTTP 404). Periksa kembali tautan yang dimasukkan.';
  }
  if (lower.includes('drm') || lower.includes('encrypted')) {
    return 'Konten dilindungi oleh DRM atau enkripsi digital dan tidak dapat diunduh.';
  }

  // Jika ringkas, gunakan langsung; jika terlalu panjang bersihkan baris log teknis
  const lines = rawError.split('\n').filter((l) => l.trim().startsWith('ERROR:'));
  if (lines.length > 0) {
    return lines[0].replace(/^ERROR:\s*/, '').trim();
  }

  return 'Gagal memproses media. Pastikan tautan masih aktif dan dapat diakses publik.';
}

// Cache hasil pengecekan kesehatan sistem agar tidak berulang kali memanggil process CLI
let cachedHealthResult: { data: SystemHealth; timestamp: number } | null = null;

// Dapatkan informasi kesehatan sistem dan dependensi secara asinkron (non-blocking)
export async function checkSystemHealth(
  forceRefresh: boolean = false,
  redactPaths: boolean = false
): Promise<SystemHealth> {
  const now = Date.now();
  let health: SystemHealth;

  if (!forceRefresh && cachedHealthResult && now - cachedHealthResult.timestamp < 120000) {
    health = cachedHealthResult.data;
  } else {
    const config = getConfig();
    health = {
      ytdlp: {
        available: false,
        path: config.ytdlpPath,
      },
      ffmpeg: {
        available: false,
        path: config.ffmpegPath,
      },
      downloadDir: {
        path: config.downloadDir,
        writable: false,
      },
      operatingSystem: process.platform === 'win32' ? 'Windows' : `${process.platform} (WSL/Linux)`,
    };

    // Jalankan cek yt-dlp dan ffmpeg secara paralel & non-blocking
    await Promise.all([
      (async () => {
        try {
          const { stdout } = await execFileAsync(config.ytdlpPath, ['--version'], {
            encoding: 'utf-8',
            timeout: 5000,
          });
          health.ytdlp.available = true;
          health.ytdlp.version = stdout.trim();
        } catch (err: unknown) {
          const error = err as Error;
          health.ytdlp.error = error.message;
        }
      })(),
      (async () => {
        try {
          const { stdout } = await execFileAsync(config.ffmpegPath, ['-version'], {
            encoding: 'utf-8',
            timeout: 5000,
          });
          const firstLine = stdout.trim().split('\n')[0] || '';
          health.ffmpeg.available = true;
          health.ffmpeg.version = firstLine.replace(/^ffmpeg version\s*/i, '').trim();
        } catch (err: unknown) {
          const error = err as Error;
          health.ffmpeg.error = error.message;
        }
      })(),
    ]);

    // Cek direktori unduhan
    try {
      if (!fs.existsSync(config.downloadDir)) {
        fs.mkdirSync(config.downloadDir, { recursive: true });
      }
      const testFile = `${config.downloadDir}/.write-test-${Date.now()}`;
      fs.writeFileSync(testFile, 'ok');
      fs.unlinkSync(testFile);
      health.downloadDir.writable = true;
    } catch {
      health.downloadDir.writable = false;
    }

    cachedHealthResult = { data: health, timestamp: now };
  }

  if (!redactPaths) {
    return health;
  }

  // Untuk permintaan non-admin/publik, sembunyikan path fisik sistem host
  return {
    ytdlp: {
      available: health.ytdlp.available,
      path: health.ytdlp.available ? 'configured' : 'missing',
      version: health.ytdlp.version,
    },
    ffmpeg: {
      available: health.ffmpeg.available,
      path: health.ffmpeg.available ? 'configured' : 'missing',
      version: health.ffmpeg.version,
    },
    downloadDir: {
      path: 'local-storage',
      writable: health.downloadDir.writable,
    },
    operatingSystem: health.operatingSystem,
  };
}

export interface EstimatedSizeResult {
  bytes?: number;
  formatted?: string;
  isExact?: boolean;
}

// Perkirakan ukuran berkas (dalam byte dan string terformat) untuk setiap pilihan kualitas
export function estimateOptionSizeDetails(
  optionId: string,
  type: 'video' | 'audio',
  info: any
): EstimatedSizeResult {
  const formats: any[] = Array.isArray(info?.formats) ? info.formats : [];
  const duration: number | undefined =
    typeof info?.duration === 'number' && info.duration > 0 ? info.duration : undefined;

  // 1. Cari ukuran audio yang dipakai unduhan (ba = audio-only terakhir di daftar)
  let bestAudioBytes = 0;
  let audioIsExact = false;
  const audioOnlyFormats = formats.filter(
    (f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')
  );
  if (audioOnlyFormats.length > 0) {
    const bestAudio = audioOnlyFormats[audioOnlyFormats.length - 1];
    const directSize = bestAudio.filesize || bestAudio.filesize_approx;
    if (typeof directSize === 'number' && directSize > 0) {
      bestAudioBytes = directSize;
      audioIsExact = typeof bestAudio.filesize === 'number' && bestAudio.filesize > 0;
    } else {
      // Fallback ke format audio terakhir yang punya ukuran terukur sebelum estimasi bitrate
      const exactAudioPool = audioOnlyFormats.filter(
        (f) => typeof (f.filesize || f.filesize_approx) === 'number' && (f.filesize || f.filesize_approx) > 0
      );
      if (exactAudioPool.length > 0) {
        const pickedAudio = exactAudioPool[exactAudioPool.length - 1];
        bestAudioBytes = pickedAudio.filesize || pickedAudio.filesize_approx;
        audioIsExact = typeof pickedAudio.filesize === 'number' && pickedAudio.filesize > 0;
      } else {
        const audioBitrate = bestAudio.abr || bestAudio.tbr;
        if (typeof audioBitrate === 'number' && audioBitrate > 0 && duration) {
          bestAudioBytes = Math.round(((audioBitrate * 1000) / 8) * duration);
        }
      }
    }
  }

  // Jika tipe AUDIO (MP3)
  if (type === 'audio') {
    const bitrateMap: Record<string, number> = {
      'mp3-best': 320,
      'mp3-256': 256,
      'mp3-192': 192,
      'mp3-128': 128,
    };
    const kbps = bitrateMap[optionId] || 192;
    if (duration) {
      const estimatedBytes = Math.round(((kbps * 1000) / 8) * duration);
      return { bytes: estimatedBytes, formatted: `~${formatBytes(estimatedBytes)}`, isExact: false };
    }
    if (bestAudioBytes > 0) {
      return { bytes: bestAudioBytes, formatted: `~${formatBytes(bestAudioBytes)}`, isExact: audioIsExact };
    }
    return {};
  }

  // Jika tipe VIDEO (MP4) — batas sisi pendek selaras dengan buildVideoFormatSelector
  const targetHeights: Record<string, number> = {
    best: 1080,
    '1080p': 1080,
    '720p': 720,
    '480p': 480,
  };
  const targetH = targetHeights[optionId] || 1080;
  const allowUnknown = optionId === 'best';

  let candidateVideo: any = null;
  const videoStreams = formats.filter((f) => f.vcodec && f.vcodec !== 'none');
  const videoOnlyStreams = videoStreams.filter((f) => !f.acodec || f.acodec === 'none');
  const progressiveStreams = videoStreams.filter((f) => f.acodec && f.acodec !== 'none');

  const matchingVideoOnly = videoOnlyStreams.filter((f) =>
    fitsResolutionCap(f.width, f.height, targetH, allowUnknown)
  );
  if (matchingVideoOnly.length > 0) {
    candidateVideo = matchingVideoOnly[matchingVideoOnly.length - 1];
  } else {
    const matchingProgressive = progressiveStreams.filter((f) =>
      fitsResolutionCap(f.width, f.height, targetH, allowUnknown)
    );
    if (matchingProgressive.length > 0) {
      candidateVideo = matchingProgressive[matchingProgressive.length - 1];
    } else if (videoStreams.length > 0) {
      candidateVideo = videoStreams.reduce((prev, curr) => {
        const prevShort = Math.min(prev.width || prev.height || 0, prev.height || prev.width || 0);
        const currShort = Math.min(curr.width || curr.height || 0, curr.height || curr.width || 0);
        return currShort < prevShort ? curr : prev;
      });
    }
  }

  // Utamakan stream berukuran pasti (filesize/filesize_approx) dibanding perkiraan vbr puncak HLS
  if (candidateVideo && !(candidateVideo.filesize || candidateVideo.filesize_approx)) {
    const pool = videoOnlyStreams.filter((f) =>
      fitsResolutionCap(f.width, f.height, targetH, allowUnknown)
    );
    const exactPool = pool.filter((f) => f.filesize || f.filesize_approx);
    if (exactPool.length > 0) {
      candidateVideo = exactPool[exactPool.length - 1];
    }
  }

  if (candidateVideo) {
    let videoBytes = candidateVideo.filesize || candidateVideo.filesize_approx;
    const videoIsExact = typeof candidateVideo.filesize === 'number' && candidateVideo.filesize > 0;
    if (!videoBytes && (candidateVideo.vbr || candidateVideo.tbr) && duration) {
      const br = candidateVideo.vbr || candidateVideo.tbr;
      videoBytes = Math.round(((br * 1000) / 8) * duration);
    }

    if (videoBytes && videoBytes > 0) {
      const hasAudio = candidateVideo.acodec && candidateVideo.acodec !== 'none';
      const totalEstimated = hasAudio
        ? videoBytes
        : videoBytes + (bestAudioBytes || (duration ? Math.round(((128 * 1000) / 8) * duration) : 0));
      const isExact = hasAudio ? videoIsExact : videoIsExact && audioIsExact;
      return {
        bytes: totalEstimated,
        formatted: `~${formatBytes(totalEstimated)}`,
        isExact,
      };
    }
  }

  // Fallback jika file tunggal direct
  const singleFileSize = info?.filesize || info?.filesize_approx;
  if (typeof singleFileSize === 'number' && singleFileSize > 0) {
    if (optionId === 'best' || optionId === '1080p') {
      return {
        bytes: singleFileSize,
        formatted: formatBytes(singleFileSize),
        isExact: typeof info?.filesize === 'number',
      };
    }
  }

  // Estimasi durasi standar jika bitrate stream spesifik tidak ada
  if (duration) {
    const defaultBitrateMap: Record<string, number> = {
      best: 3800,
      '1080p': 3800,
      '720p': 2000,
      '480p': 850,
    };
    const kbps = defaultBitrateMap[optionId] || 2500;
    const est = Math.round((((kbps + 128) * 1000) / 8) * duration);
    return { bytes: est, formatted: `~${formatBytes(est)}`, isExact: false };
  }

  return {};
}

export function estimateOptionSize(
  optionId: string,
  type: 'video' | 'audio',
  info: any
): string | undefined {
  return estimateOptionSizeDetails(optionId, type, info).formatted;
}

// Ekstraksi metadata media tanpa mengunduh file
export async function inspectMedia(rawUrl: string): Promise<MediaPreview> {
  return inspectMediaAttempt(rawUrl, false);
}

function hasMediaFormat(info: any): boolean {
  const formats: any[] = Array.isArray(info?.formats) ? info.formats : [];
  if (formats.length === 0 && typeof info?.url === 'string' && info.url.startsWith('http')) {
    return true;
  }
  return formats.some(
    (f) =>
      f &&
      typeof f.url === 'string' &&
      f.url.startsWith('http') &&
      ((f.vcodec && f.vcodec !== 'none') || (f.acodec && f.acodec !== 'none')) &&
      !String(f.format_id || '').startsWith('sb')
  );
}

function isYoutubeBotError(stderrData: string): boolean {
  const lower = (stderrData || '').toLowerCase();
  return (
    lower.includes('sign in to confirm') ||
    lower.includes('login required') ||
    lower.includes('requested format is not available') ||
    lower.includes('this video is unavailable') ||
    lower.includes('does not look like a netscape') ||
    lower.includes('cookies')
  );
}

async function inspectMediaAttempt(rawUrl: string, useAndroid: boolean): Promise<MediaPreview> {
  const config = getConfig();

  // Validasi keamanan URL
  const valResult = validateAndSanitizeUrl(rawUrl);
  if (!valResult.valid || !valResult.url) {
    throw new Error(valResult.error || 'URL tidak valid.');
  }

  const safeUrl = valResult.url;
  const platformInfo = detectPlatform(safeUrl);

  // Cek resolusi DNS sebelum yt-dlp dipanggil (SSRF via DNS)
  const dnsCheck = await checkHostResolvesPublic(new URL(safeUrl).hostname);
  if (!dnsCheck.ok) {
    throw new Error(dnsCheck.error || 'Domain ditolak demi keamanan.');
  }

  return new Promise((resolve, reject) => {
    const args = [
      '-J',
      '--no-warnings',
      '--no-playlist',
      '--skip-download',
      '--socket-timeout',
      '20',
    ];

    if (config.ytdlpNoCheckCertificates) {
      args.push('--no-check-certificates');
    }

    if (useAndroid) {
      args.push('--extractor-args', 'youtube:player_client=android');
    }

    if (platformInfo.platform === 'youtube' && !useAndroid) {
      args.push(...getYoutubeCookiesArgs());
      args.push(...getPotArgs());
    }

    args.push(...getPlatformHeadersArgs(safeUrl, platformInfo.platform));
    args.push('--', safeUrl);

    const child = spawn(config.ytdlpPath, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutData = '';
    let stderrData = '';

    child.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderrData += chunk.toString();
    });

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Abaikan
      }
      reject(new Error('Waktu inspeksi metadata habis (timeout). Platform sumber mungkin lambat merespons.'));
    }, 45000);

    child.on('close', (code) => {
      clearTimeout(timeout);

      if (code !== 0 || !stdoutData.trim()) {
        if (!useAndroid && platformInfo.platform === 'youtube' && isYoutubeBotError(stderrData)) {
          inspectMediaAttempt(rawUrl, true)
            .then(resolve)
            .catch(() => {
              const errorMsg = translateErrorMessage(stderrData || 'Gagal mengambil metadata media.');
              reject(new Error(errorMsg));
            });
          return;
        }
        const errorMsg = translateErrorMessage(stderrData || 'Gagal mengambil metadata media.');
        return reject(new Error(errorMsg));
      }

      try {
        const info = JSON.parse(stdoutData);

        if (!useAndroid && platformInfo.platform === 'youtube' && !hasMediaFormat(info)) {
          inspectMediaAttempt(rawUrl, true)
            .then(resolve)
            .catch(() => {
              reject(new Error('Konten memerlukan login atau verifikasi usia dari platform sumber.'));
            });
          return;
        }

        const duration = typeof info.duration === 'number' ? info.duration : undefined;

        if (config.maxDurationMinutes > 0 && duration && duration > config.maxDurationMinutes * 60) {
          return reject(
            new Error(
              `Durasi media (${Math.round(duration / 60)} menit) melampaui batas maksimal konfigurasi (${config.maxDurationMinutes} menit).`
            )
          );
        }

        const buildQualityOpt = (
          id: string,
          label: string,
          type: 'video' | 'audio',
          format: 'mp4' | 'mp3',
          description: string,
          resolution?: string
        ): QualityOption => {
          const est = estimateOptionSizeDetails(id, type, info);
          return {
            id,
            label,
            resolution,
            format,
            type,
            description,
            sizeBytes: est.bytes,
            sizeFormatted: est.formatted,
            sizeIsExact: est.isExact,
          };
        };

        const videoQualities: QualityOption[] = [
          buildQualityOpt(
            'best',
            'Kualitas Terbaik (Otomatis)',
            'video',
            'mp4',
            'Kualitas terbaik hingga 1080p dengan audio terbaik yang tersedia.'
          ),
          buildQualityOpt(
            '1080p',
            '1080p Full HD',
            'video',
            'mp4',
            'Kualitas Full HD sangat jernih dan tajam.',
            '1080p'
          ),
          buildQualityOpt(
            '720p',
            '720p HD',
            'video',
            'mp4',
            'Ukuran berkas seimbang dengan kualitas HD jernih.',
            '720p'
          ),
          buildQualityOpt(
            '480p',
            '480p SD',
            'video',
            'mp4',
            'Ukuran paling ringkas dan hemat kuota.',
            '480p'
          ),
        ];

        const audioQualities: QualityOption[] = [
          buildQualityOpt(
            'mp3-best',
            'MP3 Terbaik (~320 kbps)',
            'audio',
            'mp3',
            'Kualitas suara paling jernih dan detail.'
          ),
          buildQualityOpt(
            'mp3-256',
            'MP3 256 kbps',
            'audio',
            'mp3',
            'Kualitas audio sangat jernih standar studio.'
          ),
          buildQualityOpt(
            'mp3-192',
            'MP3 192 kbps',
            'audio',
            'mp3',
            'Kualitas audio seimbang dan cepat disimpan.'
          ),
          buildQualityOpt(
            'mp3-128',
            'MP3 128 kbps',
            'audio',
            'mp3',
            'Ukuran paling ringan dan hemat ruang.'
          ),
        ];

        let thumbnail = info.thumbnail;
        if (!thumbnail && Array.isArray(info.thumbnails) && info.thumbnails.length > 0) {
          thumbnail = info.thumbnails[info.thumbnails.length - 1].url;
        }

        const subtitles: { code: string; name: string }[] = [];
        if (info.subtitles && typeof info.subtitles === 'object') {
          for (const [code, val] of Object.entries(info.subtitles)) {
            const arr = val as any[];
            const name = arr?.[0]?.name || code;
            subtitles.push({ code, name: `${name}` });
          }
        }
        if (info.automatic_captions && typeof info.automatic_captions === 'object') {
          for (const [code, val] of Object.entries(info.automatic_captions)) {
            if (!subtitles.some((s) => s.code === code)) {
              const arr = val as any[];
              const name = arr?.[0]?.name || code;
              subtitles.push({ code, name: `${name} (Otomatis)` });
            }
          }
        }
        subtitles.sort((a, b) => {
          if (a.code.startsWith('id')) return -1;
          if (b.code.startsWith('id')) return 1;
          if (a.code.startsWith('en')) return -1;
          if (b.code.startsWith('en')) return 1;
          return a.name.localeCompare(b.name);
        });

        let directStreamUrl: string | undefined =
          typeof info.url === 'string' && info.url.startsWith('http') ? info.url : undefined;
        if (!directStreamUrl && Array.isArray(info.formats)) {
          const progressive = info.formats
            .filter(
              (f: any) =>
                typeof f.url === 'string' &&
                f.url.startsWith('http') &&
                f.vcodec !== 'none' &&
                f.acodec !== 'none'
            )
            .pop();
          if (progressive) {
            directStreamUrl = progressive.url;
          }
        }
        if (!directStreamUrl && /\.(mp4|webm|mkv|mov)(\?.*)?$/i.test(safeUrl)) {
          directStreamUrl = safeUrl;
        }

        const androidBestEst = estimateOptionSizeDetails('best', 'video', info);
        const effectiveVideoQualities = useAndroid
          ? [
              {
                id: 'best',
                label: '360p',
                resolution: '640x360',
                format: 'mp4' as const,
                type: 'video' as const,
                description: 'Kualitas standar, ukuran ringkas.',
                sizeBytes: androidBestEst.bytes,
                sizeFormatted: androidBestEst.formatted,
                sizeIsExact: androidBestEst.isExact,
              },
            ]
          : videoQualities;

        const preview: MediaPreview = {
          id: info.id || `media-${Date.now()}`,
          url: safeUrl,
          directStreamUrl,
          title: info.title || 'Media Tanpa Judul',
          platform: platformInfo.platform,
          platformName: platformInfo.platformName,
          uploader: info.uploader || info.channel || info.creator,
          duration,
          durationFormatted: formatDuration(duration),
          thumbnail,
          description: info.description ? info.description.slice(0, 200) : undefined,
          videoQualities: effectiveVideoQualities,
          audioQualities,
          subtitles: subtitles.slice(0, 20),
          youtubeFallback: useAndroid || undefined,
        };

        resolve(preview);
      } catch (err: unknown) {
        const error = err as Error;
        reject(new Error(`Gagal memproses data metadata JSON: ${error.message}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(new Error(`Gagal menjalankan executable yt-dlp: ${err.message}`));
    });
  });
}
