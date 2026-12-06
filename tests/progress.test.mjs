import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DownloadProgressTracker,
  parseYtdlpProgressLine,
  parseFfmpegStderrLine,
  formatEtaIndonesian,
  isMissingMetric,
} from '../src/lib/download-progress.ts';
import { estimateOptionSizeDetails } from '../src/lib/media-service.ts';

function createMockJob(overrides = {}) {
  return {
    id: 'job_test_1',
    ownerSessionId: 'session_1',
    url: 'https://www.youtube.com/watch?v=test',
    title: 'Sample Video',
    platform: 'youtube',
    platformName: 'YouTube',
    type: 'video',
    qualityId: '1080p',
    qualityLabel: '1080p Full HD',
    status: 'pending',
    progress: 0,
    createdAt: Date.now(),
    ...overrides,
  };
}

test('Sanitasi Metrik Menolak N/A, ~N/A, Unknown, & ANSI Escape Codes', () => {
  assert.equal(isMissingMetric('N/A'), true);
  assert.equal(isMissingMetric('~  N/A'), true);
  assert.equal(isMissingMetric('NA'), true);
  assert.equal(isMissingMetric('Unknown B/s'), true);
  assert.equal(isMissingMetric('\x1b[0;32mN/A\x1b[0m'), true);
  assert.equal(isMissingMetric('45.2%'), false);

  const line =
    'DOWNLOAD_PROGRESS:downloading|5242880|N/A|N/A|Unknown B/s|N/A|NA|NA|  N/A|avc1|mp4a';
  const parsed = parseYtdlpProgressLine(line);
  assert.ok(parsed);
  assert.equal(parsed.downloadedBytes, 5242880);
  assert.equal(parsed.totalBytes, undefined);
  assert.equal(parsed.totalBytesEstimate, undefined);
  assert.equal(parsed.speedBytesPerSec, undefined);
  assert.equal(parsed.etaSeconds, undefined);
  assert.equal(parsed.percent, undefined);

  const job = createMockJob();
  const tracker = new DownloadProgressTracker(job);
  tracker.initJob(job);
  tracker.applyYtdlpProgress(job, parsed, 1000);

  assert.equal(job.downloadedFormatted, '5.00 MB');
  assert.equal(job.totalFormatted, undefined, 'Tidak boleh menampilkan N/A saat total tidak diketahui');
  assert.equal(job.speed, undefined);
  assert.equal(job.eta, undefined);
});

test('Progres HLS Fragment Tanpa total_bytes Tetap Menghitung %, Estimasi Ukuran, & ETA', () => {
  const job = createMockJob();
  const tracker = new DownloadProgressTracker(job);
  tracker.initJob(job);

  // Fragmen 10 dari 40 (25%), 10 MB terunduh, total_bytes = N/A, speed = 2 MB/s, eta = 15s
  const line =
    'DOWNLOAD_PROGRESS:downloading|10485760|N/A|NA|2097152|15|10|40|N/A|avc1|mp4a';
  const parsed = parseYtdlpProgressLine(line);
  assert.ok(parsed);
  tracker.applyYtdlpProgress(job, parsed, 2000);

  assert.equal(job.fragmentIndex, 10);
  assert.equal(job.fragmentCount, 40);
  assert.ok(job.progress > 20 && job.progress < 30, `Progres harus ~25% (got ${job.progress})`);
  assert.equal(job.downloadedFormatted, '10.00 MB');
  assert.equal(job.totalFormatted, '~40.00 MB');
  assert.equal(job.totalIsEstimated, true);
  assert.equal(job.speed, '2.00 MB/s');
  assert.equal(job.eta, '15 dtk');
});

test('Progres Multi-Stream (Video -> Audio -> Merge) Monoton Halus Tanpa Lompat Balik ke 0%', () => {
  const job = createMockJob({ type: 'video' });
  const tracker = new DownloadProgressTracker(job);
  tracker.initJob(job);

  // Stream 1: Video-only 50% (20 MB / 40 MB)
  tracker.applyYtdlpProgress(
    job,
    parseYtdlpProgressLine(
      'DOWNLOAD_PROGRESS:downloading|20971520|41943040|NA|4194304|5|NA|NA|50.0%|avc1.640028|none'
    ),
    1000
  );
  const videoMid = job.progress;
  assert.equal(job.stage, 'downloading_video');
  assert.ok(videoMid > 35 && videoMid < 45, `Video 50% harus berada di kisaran ~40% total (got ${videoMid})`);

  // Stream 1 selesai (40 MB / 40 MB)
  tracker.applyYtdlpProgress(
    job,
    parseYtdlpProgressLine(
      'DOWNLOAD_PROGRESS:finished|41943040|41943040|NA|4194304|0|NA|NA|100%|avc1.640028|none'
    ),
    2000
  );
  const afterVideo = job.progress;
  assert.ok(afterVideo >= 77 && afterVideo <= 80, `Setelah video selesai harus ~78% (got ${afterVideo})`);

  // Stream 2: Audio-only mulai 10% (0.5 MB / 5 MB) -> TIDAK BOLEH mundur ke 10%!
  tracker.applyYtdlpProgress(
    job,
    parseYtdlpProgressLine(
      'DOWNLOAD_PROGRESS:downloading|524288|5242880|NA|2097152|2|NA|NA|10.0%|none|opus'
    ),
    3000
  );
  assert.equal(job.stage, 'downloading_audio');
  assert.ok(job.progress >= afterVideo, `Progres harus monoton naik (${job.progress} >= ${afterVideo})`);
  assert.equal(job.downloadedFormatted, '40.50 MB');
  assert.equal(job.totalFormatted, '45.00 MB');
  assert.equal(job.totalIsEstimated, false);

  // Tahap Merge FFmpeg
  tracker.setStage(job, 'merging', 'Menggabungkan video & audio ke MP4...', 92);
  assert.equal(job.status, 'processing');
  assert.ok(job.progress >= 92);
});

test('Parser FFmpeg stderr Menghitung Progres, Ukuran Proyeksi, & ETA Saat Trim Video', () => {
  const job = createMockJob({
    trimStart: '00:00:10',
    trimEnd: '00:00:30', // target durasi potong = 20 detik
  });
  const tracker = new DownloadProgressTracker(job);
  tracker.initJob(job);

  const parsed = parseFfmpegStderrLine(
    'frame=  300 fps= 60 q=-1.0 size=    4096KiB time=00:00:10.00 bitrate=3355.4kbits/s speed=2.00x'
  );
  assert.ok(parsed);
  assert.equal(parsed.timeSeconds, 10);
  assert.equal(parsed.sizeBytes, 4096 * 1024);
  assert.equal(parsed.speedMultiplier, 2);

  tracker.applyFfmpegStderrLine(job, 'frame=  300 fps= 60 q=-1.0 size=    4096KiB time=00:00:10.00 bitrate=3355.4kbits/s speed=2.00x');
  assert.equal(job.stage, 'trimming');
  assert.ok(job.progress >= 45 && job.progress <= 50, `Setengah durasi trim harus ~47% (got ${job.progress})`);
  assert.equal(job.downloadedFormatted, '4.00 MB');
  assert.equal(job.totalFormatted, '~8.00 MB');
  assert.equal(job.eta, '5 dtk');
});

test('Format ETA Bahasa Indonesia & Estimasi Ukuran Audio Fallback tbr/filesize', () => {
  assert.equal(formatEtaIndonesian(0), '< 1 dtk');
  assert.equal(formatEtaIndonesian(14), '14 dtk');
  assert.equal(formatEtaIndonesian(125), '2 mnt 05 dtk');
  assert.equal(formatEtaIndonesian(3720), '1 jam 2 mnt');

  const hlsInfo = {
    duration: 100,
    formats: [
      { vcodec: 'none', acodec: 'mp4a', filesize: 1_600_000 },
      { vcodec: 'none', acodec: 'mp4a', tbr: 128 }, // terakhir tanpa filesize -> fallback ke exact audio sebelumnya
      { vcodec: 'avc1', acodec: 'none', width: 1920, height: 1080, filesize: 20_000_000 },
    ],
  };
  const details = estimateOptionSizeDetails('1080p', 'video', hlsInfo);
  assert.equal(details.bytes, 21_600_000);
  assert.equal(details.isExact, true);
  assert.ok(details.formatted?.includes('MB'));
});
