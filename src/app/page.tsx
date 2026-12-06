'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Navbar from '@/components/Navbar';
import UrlInputSection from '@/components/UrlInputSection';
import MediaPreviewCard from '@/components/MediaPreviewCard';
import ActiveJobCard from '@/components/ActiveJobCard';
import BatchActiveJobsCard from '@/components/BatchActiveJobsCard';
import RecentDownloadsList from '@/components/RecentDownloadsList';
import FileCompressorSection from '@/components/FileCompressorSection';
import FileConverterSection from '@/components/FileConverterSection';
// YoutubeCookiesSettings sengaja tidak ditampilkan di halaman publik
// (situs siap pakai tanpa panel teknis; akses API cookie dibatasi lokal/ADMIN_SECRET).
import { MediaPreview, Job } from '@/lib/types';
import { ShieldCheck, Zap } from 'lucide-react';

const isJobRunning = (j: Job) =>
  j.status === 'pending' || j.status === 'downloading' || j.status === 'processing';

export default function HomePage() {
  const [activeTab, setActiveTab] = useState<'downloader' | 'compressor' | 'converter'>('downloader');

  const [url, setUrl] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | undefined>(undefined);
  const [preview, setPreview] = useState<MediaPreview | null>(null);

  const [activeJobs, setActiveJobs] = useState<Job[]>([]);
  const [recentJobs, setRecentJobs] = useState<Job[]>([]);
  const [isLoadingJobs, setIsLoadingJobs] = useState(false);
  const [isBatchDownloading, setIsBatchDownloading] = useState(false);
  const [preselectedCompressFile, setPreselectedCompressFile] = useState<string | null>(null);

  const hasHydratedActiveRef = useRef(false);

  // Ambil daftar riwayat unduhan dan pulihkan unduhan aktif bila halaman baru di-refresh (F5)
  const fetchRecentJobs = useCallback(async () => {
    setIsLoadingJobs(true);
    try {
      const res = await fetch('/api/jobs', { cache: 'no-store' });
      const data = await res.json();
      if (data.success && Array.isArray(data.data)) {
        const fetched: Job[] = data.data;
        setRecentJobs(fetched);

        if (!hasHydratedActiveRef.current) {
          hasHydratedActiveRef.current = true;
          const running = fetched.filter(isJobRunning);
          if (running.length > 0) {
            setActiveJobs((prev) => {
              const existingIds = new Set(prev.map((j) => j.id));
              const merged = [...prev];
              for (const job of running) {
                if (!existingIds.has(job.id)) {
                  merged.push(job);
                }
              }
              return merged;
            });
          }
        }
      }
    } catch {
      // Abaikan error fetch
    } finally {
      setIsLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    fetchRecentJobs();
  }, [fetchRecentJobs]);

  // Polling status untuk semua pekerjaan yang sedang aktif setiap 500ms agar progres halus
  const hasRunningJobs = activeJobs.some(isJobRunning);

  useEffect(() => {
    if (!hasRunningJobs) return;

    const interval = setInterval(async () => {
      try {
        const res = await fetch('/api/jobs', { cache: 'no-store' });
        const data = await res.json();
        if (data.success && Array.isArray(data.data)) {
          const map = new Map<string, Job>(data.data.map((j: Job) => [j.id, j]));
          setActiveJobs((prev) => prev.map((oldJob) => map.get(oldJob.id) || oldJob));
          setRecentJobs(data.data);
        }
      } catch {
        // Abaikan
      }
    }, 500);

    return () => clearInterval(interval);
  }, [hasRunningJobs]);

  // Aksi Analisis URL
  const handleAnalyze = async () => {
    if (!url.trim()) return;

    setIsAnalyzing(true);
    setAnalyzeError(undefined);
    setPreview(null);

    try {
      const res = await fetch('/api/jobs/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal memeriksa tautan media.');
      }

      setPreview(data.data);
    } catch (err: unknown) {
      const error = err as Error;
      setAnalyzeError(error.message);
    } finally {
      setIsAnalyzing(false);
    }
  };

  // Mulai Proses Unduhan Tunggal
  const [isStartingDownload, setIsStartingDownload] = useState(false);
  const handleStartDownload = async (
    type: 'video' | 'audio',
    qualityId: string,
    options?: {
      trimStart?: string;
      trimEnd?: string;
      subtitleLang?: string;
      youtubeClient?: 'android';
      estimatedSizeBytes?: number;
      durationSeconds?: number;
    }
  ) => {
    if (!preview) return;

    setIsStartingDownload(true);
    try {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: preview.url,
          type,
          qualityId,
          title: preview.title,
          thumbnail: preview.thumbnail,
          trimStart: options?.trimStart,
          trimEnd: options?.trimEnd,
          subtitleLang: options?.subtitleLang,
          youtubeClient: options?.youtubeClient,
          estimatedSizeBytes: options?.estimatedSizeBytes,
          durationSeconds: options?.durationSeconds,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal memulai unduhan.');
      }

      // Pertahankan pekerjaan lain yang masih aktif berjalan alih-alih menimpanya
      setActiveJobs((prev) => {
        const stillRunning = prev.filter(isJobRunning);
        return [data.data, ...stillRunning];
      });
      setPreview(null);
      fetchRecentJobs();
    } catch (err: unknown) {
      const error = err as Error;
      setAnalyzeError(error.message);
    } finally {
      setIsStartingDownload(false);
    }
  };

  // Unduhan Batch (Banyak Tautan dengan Kustomisasi Resolusi)
  const handleBatchDownload = async (
    items: Array<{
      url: string;
      type: 'video' | 'audio';
      qualityId: string;
      title: string;
      thumbnail?: string;
      youtubeClient?: 'android';
      estimatedSizeBytes?: number;
      durationSeconds?: number;
    }>
  ) => {
    if (items.length === 0) return;

    setIsBatchDownloading(true);
    setAnalyzeError(undefined);

    try {
      const res = await fetch('/api/jobs/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal menambahkan antrean unduhan batch.');
      }

      if (Array.isArray(data.data) && data.data.length > 0) {
        setActiveJobs((prev) => {
          const stillRunning = prev.filter(isJobRunning);
          return [...data.data, ...stillRunning];
        });
      }

      if (Array.isArray(data.errors) && data.errors.length > 0) {
        setAnalyzeError(
          `${data.errors.length} tautan tidak dapat dimasukkan ke antrean (${data.errors[0].error}).`
        );
      }

      fetchRecentJobs();
    } catch (err: unknown) {
      const error = err as Error;
      setAnalyzeError(error.message);
    } finally {
      setIsBatchDownloading(false);
    }
  };

  // Batalkan Unduhan
  const handleCancelJob = async (jobId: string): Promise<boolean> => {
    try {
      const res = await fetch(`/api/jobs/${jobId}/cancel`, {
        method: 'POST',
      });
      const data = await res.json();
      if (data.success && data.data) {
        setActiveJobs((prev) => prev.map((j) => (j.id === jobId ? data.data : j)));
        fetchRecentJobs();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const handleDismissSingleJob = (jobId: string) => {
    setActiveJobs((prev) => prev.filter((j) => j.id !== jobId));
  };

  const handleDismissAllJobs = () => {
    setActiveJobs([]);
  };

  const handleScrollToHistory = () => {
    setActiveTab('downloader');
    setTimeout(() => {
      const el = document.getElementById('recent-downloads');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth' });
      }
    }, 100);
  };

  const handleCompressFromHistory = (filename: string) => {
    setPreselectedCompressFile(filename);
    setActiveTab('compressor');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="min-h-screen bg-obsidian-canvas text-white flex flex-col justify-between">
      <div>
        <Navbar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          onScrollToHistory={handleScrollToHistory}
        />

        <main className="mx-auto max-w-[1100px] px-4 py-8 space-y-6">
          {activeTab === 'downloader' && (
            <div className="space-y-6">
              <UrlInputSection
                url={url}
                setUrl={setUrl}
                isLoading={isAnalyzing}
                onAnalyze={handleAnalyze}
                onBatchDownload={handleBatchDownload}
                isBatchDownloading={isBatchDownloading}
                errorMessage={analyzeError}
                onClearError={() => setAnalyzeError(undefined)}
              />

              {/* Kartu Pratinjau Media selalu tampil saat hasil analisis tersedia */}
              {preview && (
                <MediaPreviewCard
                  key={`${preview.id}_${preview.url}`}
                  preview={preview}
                  onStartDownload={handleStartDownload}
                  isStarting={isStartingDownload}
                />
              )}

              {activeJobs.length === 1 && (
                <ActiveJobCard
                  job={activeJobs[0]}
                  onCancelJob={handleCancelJob}
                  onDismiss={() => handleDismissSingleJob(activeJobs[0].id)}
                />
              )}

              {activeJobs.length > 1 && (
                <BatchActiveJobsCard
                  jobs={activeJobs}
                  onCancelJob={handleCancelJob}
                  onDismissJob={handleDismissSingleJob}
                  onDismissAll={handleDismissAllJobs}
                />
              )}

              <RecentDownloadsList
                jobs={recentJobs}
                onRefresh={fetchRecentJobs}
                isLoading={isLoadingJobs}
                onCompressFile={handleCompressFromHistory}
              />
            </div>
          )}

          {activeTab === 'compressor' && (
            <div className="space-y-6">
              <FileCompressorSection
                initialLocalFilename={preselectedCompressFile}
                onConsumeInitialFile={() => setPreselectedCompressFile(null)}
              />
            </div>
          )}

          {activeTab === 'converter' && (
            <div className="space-y-6">
              <FileConverterSection />
            </div>
          )}
        </main>
      </div>

      <footer className="border-t border-obsidian-border bg-obsidian-lowest py-6 text-center text-xs text-obsidian-faint">
        <div className="mx-auto max-w-[1100px] px-4 flex flex-col sm:flex-row items-center justify-between gap-3">
          <span>
            &copy; 2026 Drovio. Unduh media, kompres, dan konversi berkas dengan mudah dan aman.
          </span>
          <div className="flex items-center gap-4 text-obsidian-muted">
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-violet-accent" /> Privasi Terjamin
            </span>
            <span className="flex items-center gap-1.5">
              <Zap className="h-4 w-4 text-emerald-accent" /> Cepat &amp; Ringan
            </span>
          </div>
        </div>
      </footer>
    </div>
  );
}
