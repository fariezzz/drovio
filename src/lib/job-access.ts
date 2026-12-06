import type { Job } from './types';
import { canAccessPrivateJob } from './private-history';
import { createShareToken } from './share-token';

export { canAccessPrivateJob } from './private-history';

export type PublicJob = Omit<Job, 'ownerSessionId'> & {
  shareToken: string;
};

export function filterJobsForSession(jobs: Job[], sessionId: string): Job[] {
  return jobs.filter((job) => canAccessPrivateJob(job.ownerSessionId, sessionId));
}

export function getOwnedJob(jobs: Job[], id: string, sessionId: string): Job | undefined {
  const job = jobs.find((candidate) => candidate.id === id);
  return job && canAccessPrivateJob(job.ownerSessionId, sessionId) ? job : undefined;
}

export function toPublicJob(job: Job): PublicJob {
  const { ownerSessionId: _ownerSessionId, ...publicJob } = job;
  return {
    ...publicJob,
    shareToken: createShareToken('job', job.id),
  };
}

export function toPublicJobs(jobs: Job[]): PublicJob[] {
  return jobs.map(toPublicJob);
}
