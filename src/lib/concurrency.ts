// Pembatas konkurensi ringan (semaphore) untuk mencegah lonjakan CPU/RAM
// saat banyak permintaan batch preview yt-dlp atau transcoding FFmpeg masuk bersamaan.
export type ConcurrencyLimiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createLimiter(maxConcurrent: number): ConcurrencyLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const next = () => {
    active--;
    const resume = queue.shift();
    if (resume) {
      resume();
    }
  };

  return async function runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active++;
    try {
      return await task();
    } finally {
      next();
    }
  };
}

declare global {
  // eslint-disable-next-line no-var
  var __batchPreviewLimiter: ConcurrencyLimiter | undefined;
  // eslint-disable-next-line no-var
  var __mediaTranscodeLimiter: ConcurrencyLimiter | undefined;
}

export function getBatchPreviewLimiter(): ConcurrencyLimiter {
  if (!global.__batchPreviewLimiter) {
    global.__batchPreviewLimiter = createLimiter(4);
  }
  return global.__batchPreviewLimiter;
}

export function getMediaTranscodeLimiter(): ConcurrencyLimiter {
  if (!global.__mediaTranscodeLimiter) {
    global.__mediaTranscodeLimiter = createLimiter(2);
  }
  return global.__mediaTranscodeLimiter;
}
