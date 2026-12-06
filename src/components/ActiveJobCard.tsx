'use client';

import React, { useState, useEffect } from 'react';
import {
  Download,
  AlertCircle,
  CheckCircle2,
  XCircle,
  RefreshCw,
  FileCheck,
  AlertTriangle,
  Share2,
  Scissors,
  Subtitles,
  Check,
  Loader2,
  Gauge,
  Clock,
  HardDrive,
  Timer,
} from 'lucide-react';
import { Job } from '@/lib/types';

interface ActiveJobCardProps {
  job: Job;
  onCancelJob: (id: string) => void | Promise<boolean | void>;
  onDismiss: () => void;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export default function ActiveJobCard({
  job,
  onCancelJob,
  onDismiss,
}: ActiveJobCardProps) {
  const [showConfirmCancel, setShowConfirmCancel] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [copiedShare, setCopiedShare] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isCompleted = job.status === 'completed';
  const isFailed = job.status === 'failed';
  const isCancelled = job.status === 'cancelled';
  const isActive =
    job.status === 'pending' || job.status === 'downloading' || job.status === 'processing';

  useEffect(() => {
    setIsCancelling(false);
  }, [job.id, job.status]);

  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isActive, job.id]);

  const handleShare = async () => {
    if (typeof window === 'undefined') return;
    const shareQuery = job.shareToken ? `?share=${encodeURIComponent(job.shareToken)}` : '';
    const downloadUrl = `${window.location.origin}/api/jobs/${job.id}/file${shareQuery}`;

    if (navigator.share) {
      try {
        await navigator.share({
          title: job.title,
          text: `Unduh berkas: ${job.title}`,
          url: downloadUrl,
        });
        return;
      } catch {}
    }

    try {
      await navigator.clipboard.writeText(downloadUrl);
      setCopiedShare(true);
      setTimeout(() => setCopiedShare(false), 2500);
    } catch {}
  };

  const handleConfirmCancel = async () => {
    setIsCancelling(true);
    setShowConfirmCancel(false);
    try {
      await onCancelJob(job.id);
    } finally {
      setIsCancelling(false);
    }
  };

  const getStatusBadge = () => {
    switch (job.status) {
      case 'pending':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-400 border border-amber-500/30">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
            Menyiapkan
          </span>
        );
      case 'downloading':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-violet-muted px-2.5 py-0.5 text-xs font-medium text-violet-accent border border-violet-accent/30">
            <Loader2 className="h-3 w-3 animate-spin text-violet-accent" />
            Sedang Mengunduh
          </span>
        );
      case 'processing':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-violet-muted px-2.5 py-0.5 text-xs font-medium text-violet-hover border border-violet-accent/30">
            <RefreshCw className="h-3 w-3 animate-spin text-violet-accent" />
            Memproses Berkas
          </span>
        );
      case 'completed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-emerald-muted px-2.5 py-0.5 text-xs font-medium text-emerald-accent border border-emerald-accent/30">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-accent" />
            Selesai
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-crimson-muted px-2.5 py-0.5 text-xs font-medium text-crimson-accent border border-crimson-accent/30">
            <AlertCircle className="h-3.5 w-3.5 text-crimson-accent" />
            Gagal
          </span>
        );
      case 'cancelled':
        return (
          <span className="inline-flex items-center gap-1.5 rounded bg-obsidian-lowest px-2.5 py-0.5 text-xs font-medium text-obsidian-muted border border-obsidian-border">
            <XCircle className="h-3.5 w-3.5 text-obsidian-faint" />
            Dibatalkan
          </span>
        );
    }
  };

  const activeStepIndex =
    job.status === 'pending' || job.stage === 'queued' || job.stage === 'preparing'
      ? 0
      : job.status === 'processing' ||
        job.stage === 'merging' ||
        job.stage === 'converting_audio' ||
        job.stage === 'syncing_trim'
      ? 2
      : 1;

  const isConnectingIndeterminate =
    job.status === 'pending' ||
    (Boolean(job.isIndeterminate) && job.status === 'downloading' && job.progress <= 5);
  const isProcessingStriped = job.status === 'processing';
  const clampedProgress = Math.min(100, Math.max(0, job.progress || 0));

  const sizeDisplay = (() => {
    if (job.downloadedFormatted && job.totalFormatted) {
      return `${job.downloadedFormatted} / ${job.totalFormatted}`;
    }
    if (job.downloadedFormatted) {
      return job.downloadedFormatted;
    }
    if (job.totalFormatted) {
      return `0 B / ${job.totalFormatted}`;
    }
    return isConnectingIndeterminate ? 'Menghubungkan...' : 'Menghitung...';
  })();

  const speedDisplay =
    job.speed || (isProcessingStriped ? 'Proses lokal FFmpeg' : 'Menghitung...');
  const etaDisplay =
    job.eta ||
    (isProcessingStriped
      ? 'Hampir selesai...'
      : isConnectingIndeterminate
      ? 'Menyiapkan...'
      : 'Menghitung...');
  const elapsedDisplay = formatElapsed(nowMs - (job.startedAt || job.createdAt));

  const stageDescription =
    job.stageLabel ||
    (job.status === 'pending'
      ? 'Menunggu antrean...'
      : job.status === 'processing'
      ? 'Memproses berkas akhir...'
      : 'Sedang mengunduh media...');

  const cleanFilename = job.outputFilename
    ? job.outputFilename.replace(/\s*\[job_[^\]]+\]/g, '')
    : job.title;

  return (
    <div className="rounded-xl border border-obsidian-border bg-obsidian-surface p-5 md:p-6 shadow-xl space-y-4">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-obsidian-border pb-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-obsidian-muted">
          Status Unduhan
        </span>
        <div>{getStatusBadge()}</div>
      </div>

      {/* Informasi Judul */}
      <div>
        <h4 className="text-sm font-semibold text-white line-clamp-1">{job.title}</h4>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-obsidian-muted">
          <span className="text-white font-medium">{job.platformName}</span>
          <span>-</span>
          <span className="rounded bg-obsidian-lowest px-1.5 py-0.5 text-violet-accent border border-obsidian-border">
            {job.qualityLabel}
          </span>
          {job.trimRange && (
            <span className="flex items-center gap-1 rounded bg-obsidian-lowest px-1.5 py-0.5 text-violet-accent border border-obsidian-border font-mono text-[11px]">
              <Scissors className="h-3 w-3" />
              <span>{job.trimRange}</span>
            </span>
          )}
          {job.subtitleLang && (
            <span className="flex items-center gap-1 rounded bg-obsidian-lowest px-1.5 py-0.5 text-emerald-accent border border-obsidian-border font-mono text-[11px]">
              <Subtitles className="h-3 w-3" />
              <span>Sub: {job.subtitleLang}</span>
            </span>
          )}
        </div>
      </div>

      {/* Status: Sedang Aktif */}
      {isActive && (
        <div className="space-y-3.5 pt-1">
          {/* Indikator Tahapan Ringkas */}
          <div className="flex items-center gap-1.5 text-[11px]">
            {['Siapkan', 'Unduh', 'Finalisasi'].map((stepName, idx) => {
              const isDone = idx < activeStepIndex;
              const isCurrent = idx === activeStepIndex;
              return (
                <React.Fragment key={stepName}>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 border font-medium transition-colors ${
                      isDone
                        ? 'border-emerald-accent/30 bg-emerald-muted text-emerald-accent'
                        : isCurrent
                        ? 'border-violet-accent/40 bg-violet-muted text-violet-accent'
                        : 'border-obsidian-border bg-obsidian-lowest text-obsidian-faint'
                    }`}
                  >
                    {isDone ? (
                      <Check className="h-2.5 w-2.5 stroke-[3]" />
                    ) : isCurrent ? (
                      <span className="h-1.5 w-1.5 rounded-full bg-violet-accent animate-pulse" />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-obsidian-faint/50" />
                    )}
                    {stepName}
                  </span>
                  {idx < 2 && <span className="h-px flex-1 bg-obsidian-border/70 max-w-[32px]" />}
                </React.Fragment>
              );
            })}
          </div>

          {/* Progress Bar Container */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-obsidian-muted truncate">{stageDescription}</span>
                {job.fragmentCount && job.fragmentIndex ? (
                  <span className="shrink-0 rounded bg-obsidian-lowest px-1.5 py-0.5 font-mono text-[10px] text-obsidian-muted border border-obsidian-border">
                    Segmen {job.fragmentIndex}/{job.fragmentCount}
                  </span>
                ) : null}
              </div>
              <span className="font-mono font-semibold text-violet-accent shrink-0">
                {isConnectingIndeterminate
                  ? 'Menghubungkan...'
                  : `${clampedProgress.toFixed(clampedProgress >= 99.5 || clampedProgress === 0 ? 0 : 1)}%`}
              </span>
            </div>

            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-obsidian-lowest border border-obsidian-border">
              {isConnectingIndeterminate ? (
                <div className="h-full rounded-full bg-gradient-to-r from-violet-accent/60 via-violet-accent to-violet-hover drovio-progress-indeterminate" />
              ) : (
                <div
                  className={`relative h-full overflow-hidden rounded-full transition-[width] duration-500 ease-out ${
                    isProcessingStriped
                      ? 'bg-gradient-to-r from-violet-accent to-emerald-accent drovio-progress-stripes'
                      : 'bg-gradient-to-r from-violet-accent to-violet-hover drovio-progress-shimmer'
                  }`}
                  style={{ width: `${Math.max(4, clampedProgress)}%` }}
                />
              )}
            </div>
          </div>

          {/* Metrik Bar (Bebas N/A) */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 rounded-lg border border-obsidian-border bg-obsidian-lowest p-3 text-xs">
            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-obsidian-faint">
                <HardDrive className="h-3 w-3 shrink-0" />
                <span>Ukuran</span>
                {job.totalIsEstimated && job.totalFormatted && (
                  <span className="rounded bg-obsidian-surface px-1 py-0 text-[9px] text-obsidian-muted border border-obsidian-border">
                    Est.
                  </span>
                )}
              </div>
              <span className="mt-0.5 block font-medium text-white font-mono truncate" title={sizeDisplay}>
                {sizeDisplay}
              </span>
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-obsidian-faint">
                <Gauge className="h-3 w-3 shrink-0" />
                <span>Kecepatan</span>
              </div>
              <span className="mt-0.5 block font-medium text-violet-accent font-mono truncate" title={speedDisplay}>
                {speedDisplay}
              </span>
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-obsidian-faint">
                <Clock className="h-3 w-3 shrink-0" />
                <span>Sisa Waktu</span>
              </div>
              <span className="mt-0.5 block font-medium text-white font-mono truncate" title={etaDisplay}>
                {etaDisplay}
              </span>
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-obsidian-faint">
                <Timer className="h-3 w-3 shrink-0" />
                <span>Waktu Berjalan</span>
              </div>
              <span className="mt-0.5 block font-medium text-obsidian-muted font-mono">
                {elapsedDisplay}
              </span>
            </div>
          </div>

          {/* Tombol Batalkan */}
          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={() => setShowConfirmCancel(true)}
              disabled={isCancelling}
              className="flex items-center gap-1.5 rounded border border-crimson-accent/30 bg-crimson-muted px-3 py-1.5 text-xs font-medium text-crimson-accent transition-colors hover:bg-crimson-accent hover:text-white disabled:opacity-40"
            >
              <XCircle className="h-3.5 w-3.5" />
              <span>Batalkan</span>
            </button>
          </div>
        </div>
      )}

      {/* Status: Selesai */}
      {isCompleted && (
        <div className="space-y-4 pt-1">
          <div className="rounded-lg border border-emerald-accent/30 bg-emerald-muted p-4">
            <div className="flex items-start gap-3">
              <FileCheck className="h-5 w-5 text-emerald-accent shrink-0 mt-0.5" />
              <div className="flex-1 space-y-1">
                <p className="text-xs font-semibold text-emerald-accent">
                  Berkas siap diunduh ke perangkat Anda:
                </p>
                <p className="text-xs text-white break-all font-medium">{cleanFilename}</p>
                {job.outputSizeFormatted && (
                  <p className="text-[11px] text-obsidian-muted">
                    Ukuran:{' '}
                    <span className="font-semibold text-emerald-accent font-mono">
                      {job.outputSizeFormatted}
                    </span>
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Tombol Aksi Selesai */}
          <div className="flex flex-col sm:flex-row items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={onDismiss}
              className="w-full sm:w-auto rounded-lg border border-obsidian-border bg-obsidian-surface px-4 py-2 text-xs font-medium text-obsidian-muted hover:border-obsidian-border-strong hover:text-white"
            >
              Unduh Media Lain
            </button>

            <button
              type="button"
              onClick={handleShare}
              className="flex w-full sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-violet-accent/40 bg-violet-muted px-4 py-2 text-xs font-medium text-violet-accent hover:border-violet-accent hover:bg-violet-accent hover:text-obsidian-canvas transition-colors"
              title="Bagikan tautan berkas"
            >
              {copiedShare ? <Check className="h-4 w-4" /> : <Share2 className="h-4 w-4" />}
              <span>{copiedShare ? 'Tautan Disalin!' : 'Bagikan'}</span>
            </button>

            {job.subtitleFilename && job.subtitleFileExists !== false && (
              <a
                href={`/api/jobs/${job.id}/file?kind=subtitle`}
                download={job.subtitleFilename}
                className="flex w-full sm:w-auto items-center justify-center gap-2 rounded-lg border border-violet-accent/40 bg-violet-muted px-4 py-2 text-xs font-medium text-violet-accent transition-colors hover:border-violet-accent hover:bg-violet-accent hover:text-obsidian-canvas"
                title={`Unduh berkas subtitle (${job.subtitleFileSizeFormatted || job.subtitleFilename})`}
              >
                <Subtitles className="h-4 w-4" />
                <span>Unduh Subtitle</span>
              </a>
            )}

            <a
              href={`/api/jobs/${job.id}/file`}
              download={job.outputFilename || true}
              className="flex w-full sm:w-auto items-center justify-center gap-2 rounded-lg bg-emerald-accent px-6 py-2 text-xs font-semibold text-obsidian-canvas shadow-sm transition-all hover:brightness-110"
            >
              <Download className="h-4 w-4 stroke-[2.5]" />
              <span>Simpan Berkas</span>
            </a>
          </div>
        </div>
      )}

      {/* Status: Gagal */}
      {isFailed && (
        <div className="space-y-4 pt-1">
          <div className="rounded-lg border border-crimson-accent/30 bg-crimson-muted p-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-crimson-accent shrink-0 mt-0.5" />
              <div className="flex-1 space-y-1">
                <p className="text-xs font-semibold text-crimson-accent">
                  Tidak dapat mengunduh media:
                </p>
                <p className="text-xs text-obsidian-muted">
                  {job.errorMessage || 'Proses unduhan gagal. Pastikan tautan masih aktif.'}
                </p>
              </div>
            </div>
          </div>

          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-lg border border-obsidian-border bg-obsidian-surface px-4 py-2 text-xs font-medium text-obsidian-muted hover:text-white"
            >
              Tutup
            </button>
          </div>
        </div>
      )}

      {/* Status: Dibatalkan */}
      {isCancelled && (
        <div className="flex items-center justify-between rounded-lg border border-obsidian-border bg-obsidian-lowest p-3 text-xs">
          <span className="text-obsidian-muted">Unduhan telah dibatalkan.</span>
          <button
            type="button"
            onClick={onDismiss}
            className="rounded border border-obsidian-border bg-obsidian-surface px-3 py-1 text-obsidian-muted hover:text-white"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Modal Konfirmasi Pembatalan */}
      {showConfirmCancel && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-xl border border-obsidian-border bg-obsidian-surface p-5 shadow-2xl space-y-4">
            <div className="flex items-center gap-2 text-crimson-accent">
              <AlertTriangle className="h-5 w-5" />
              <h4 className="text-sm font-semibold text-white">Konfirmasi Pembatalan</h4>
            </div>
            <p className="text-xs text-obsidian-muted">
              Apakah Anda yakin ingin membatalkan proses unduhan ini?
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowConfirmCancel(false)}
                className="rounded border border-obsidian-border bg-obsidian-lowest px-3 py-1.5 text-xs text-obsidian-muted hover:text-white"
              >
                Kembali
              </button>
              <button
                type="button"
                onClick={handleConfirmCancel}
                className="rounded bg-crimson-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:brightness-110"
              >
                Ya, Batalkan
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
