import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';

export interface AppConfig {
  ytdlpPath: string;
  // PO token provider (BGUtil, 2026-11-02): direktori plugin yt-dlp dan
  // URL server token lokal. Keduanya opsional — kalau tidak ada, Drovio
  // diam-diam kembali ke jalur tanpa PO token (lalu fallback Android).
  potPluginDir: string;
  potBaseUrl: string;
  // Opsional, default false: hanya aktifkan di lingkungan yang akses
  // internetnya lewat proxy MITM dengan CA yang tidak dipercaya bundle
  // sertifikat bawaan yt-dlp (mis. VM ini). Di PC/lokal biasa biarkan
  // false agar verifikasi sertifikat TLS yt-dlp tetap aktif.
  ytdlpNoCheckCertificates: boolean;
  ffmpegPath: string;
  downloadDir: string;
  maxConcurrentDownloads: number;
  maxDurationMinutes: number;
  autoCleanupMinutes: number;
  port: number;
  host: string;
  adminSecret: string;
  shareSecret: string;
}

// Parse integer non-negatif dari variabel lingkungan tanpa terjebak nilai falsy '0'.
export function parseEnvInt(raw: string | undefined, fallback: number, min = 0): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, parsed);
}

// Cache hasil pencarian binary agar tidak berulang kali memindai disk
const binaryPathCache = new Map<string, string>();
let cachedConfigInstance: AppConfig | null = null;

// Cari executable di sistem secara fleksibel (Windows & Linux/WSL)
export function findExecutable(binaryName: string, envPath?: string): string {
  // Cek cache in-memory terlebih dahulu
  const cacheKey = `${binaryName}_${envPath || ''}`;
  if (binaryPathCache.has(cacheKey)) {
    return binaryPathCache.get(cacheKey)!;
  }

  // 1. Jika pengguna menentukan via env variable, utamakan itu
  if (envPath && envPath.trim() !== '') {
    const resolved = path.resolve(envPath.trim());
    if (fs.existsSync(resolved)) {
      binaryPathCache.set(cacheKey, resolved);
      return resolved;
    }
  }

  const isWindows = process.platform === 'win32';
  const execNames = isWindows
    ? [`${binaryName}.exe`, binaryName]
    : [binaryName, `${binaryName}.exe`];

  // 2. Cek apakah ada di direktori eksekusi lokal atau proyek
  const localDirs = [
    path.join(process.cwd(), 'bin'),
    path.join(process.cwd(), 'node_modules', '.bin'),
  ];

  if (isWindows) {
    const localAppData = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || 'C:\\Users\\ASUS', 'AppData', 'Local');
    const wingetPackages = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    const wingetLinks = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
    localDirs.push(wingetLinks);

    // Cari di dalam folder paket WinGet
    if (fs.existsSync(wingetPackages)) {
      try {
        const pkgDirs = fs.readdirSync(wingetPackages);
        for (const pkg of pkgDirs) {
          const pkgPath = path.join(wingetPackages, pkg);
          localDirs.push(pkgPath);
          localDirs.push(path.join(pkgPath, 'bin'));

          // Cari 1 tingkat subdirektori (misal ffmpeg-x.x-full_build/bin)
          try {
            const subEntries = fs.readdirSync(pkgPath, { withFileTypes: true });
            for (const sub of subEntries) {
              if (sub.isDirectory()) {
                localDirs.push(path.join(pkgPath, sub.name));
                localDirs.push(path.join(pkgPath, sub.name, 'bin'));
              }
            }
          } catch {
            // Abaikan
          }
        }
      } catch {
        // Abaikan
      }
    }
  } else {
    const homeDir = process.env.HOME || '/home/kiraya';
    localDirs.push(path.join(homeDir, '.local', 'bin'));
    localDirs.push('/usr/local/bin');
    localDirs.push('/usr/bin');
  }

  for (const dir of localDirs) {
    for (const name of execNames) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        binaryPathCache.set(cacheKey, full);
        return full;
      }
    }
  }

  // 3. Cek via `where` di Windows atau `which` di Unix
  try {
    const checkBin = isWindows ? 'where' : 'which';
    const result = execFileSync(checkBin, [binaryName], {
      stdio: ['pipe', 'pipe', 'ignore'],
      encoding: 'utf-8',
    });
    const firstLine = result.split(/\r?\n/)[0]?.trim();
    if (firstLine && fs.existsSync(firstLine)) {
      binaryPathCache.set(cacheKey, firstLine);
      return firstLine;
    }
  } catch {
    // Abaikan jika tidak ditemukan via CLI
  }

  // Fallback ke nama biner bawaan
  const fallback = isWindows ? `${binaryName}.exe` : binaryName;
  binaryPathCache.set(cacheKey, fallback);
  return fallback;
}

export function getConfig(): AppConfig {
  if (cachedConfigInstance) {
    return cachedConfigInstance;
  }

  const downloadDirEnv = process.env.DOWNLOAD_DIR || './downloads';
  const resolvedDownloadDir = path.isAbsolute(downloadDirEnv)
    ? downloadDirEnv
    : path.join(process.cwd(), downloadDirEnv);

  // Pastikan folder unduhan ada
  if (!fs.existsSync(resolvedDownloadDir)) {
    try {
      fs.mkdirSync(resolvedDownloadDir, { recursive: true });
    } catch {
      // Abaikan jika gagal membuat saat inisialisasi
    }
  }

  const ytdlp = findExecutable('yt-dlp', process.env.YTDLP_PATH);
  const ffmpeg = findExecutable('ffmpeg', process.env.FFMPEG_PATH);

  cachedConfigInstance = {
    ytdlpPath: ytdlp,
    // Default: ~/workspace/bgutil-plugins kalau Drovio jalan dari
    // ~/workspace/drovio. Di PC tanpa BGUtil, folder ini tidak ada dan
    // getPotArgs() akan mengembalikan [] (aman, tanpa error).
    potPluginDir: process.env.BGUTIL_PLUGIN_DIR ||
      path.join(process.cwd(), '..', 'bgutil-plugins'),
    potBaseUrl: process.env.BGUTIL_BASE_URL || 'http://127.0.0.1:4416',
    ytdlpNoCheckCertificates:
      process.env.YTDLP_NO_CHECK_CERTIFICATES === 'true' ||
      process.env.YTDLP_NO_CHECK_CERTIFICATES === '1',
    ffmpegPath: ffmpeg,
    downloadDir: resolvedDownloadDir,
    maxConcurrentDownloads: parseEnvInt(process.env.MAX_CONCURRENT_DOWNLOADS, 1, 1),
    maxDurationMinutes: parseEnvInt(process.env.MAX_DURATION_MINUTES, 180, 0),
    autoCleanupMinutes: parseEnvInt(process.env.AUTO_CLEANUP_MINUTES, 60, 0),
    port: parseEnvInt(process.env.PORT, 48888, 1),
    host: process.env.HOST || '0.0.0.0',
    adminSecret: (process.env.ADMIN_SECRET || '').trim(),
    shareSecret: (process.env.SHARE_SECRET || '').trim(),
  };

  return cachedConfigInstance;
}
