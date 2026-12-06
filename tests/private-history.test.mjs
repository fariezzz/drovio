import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionId,
  isValidSessionId,
  canAccessPrivateJob,
} from '../src/lib/private-history-core.mjs';
import { createShareToken, verifyShareToken } from '../src/lib/share-token.ts';
import { toPublicJob } from '../src/lib/job-access.ts';
import { getJobManager } from '../src/lib/job-queue.ts';

test('Sesi privat menghasilkan ID acak dengan format valid', () => {
  const first = createSessionId();
  const second = createSessionId();

  assert.equal(isValidSessionId(first), true);
  assert.equal(first.length, 43);
  assert.notEqual(first, second);
});

test('Riwayat hanya dapat diakses oleh sesi pemilik pekerjaan', () => {
  const owner = createSessionId();
  const other = createSessionId();

  assert.equal(canAccessPrivateJob(owner, owner), true);
  assert.equal(canAccessPrivateJob(owner, other), false);
  assert.equal(canAccessPrivateJob(undefined, owner), false);
  assert.equal(canAccessPrivateJob(owner, undefined), false);
});

test('Signed Share Token HMAC Valid Hanya untuk Resource & Kind yang Cocok', () => {
  const token = createShareToken('job', 'job_12345_abc');
  assert.equal(verifyShareToken('job', 'job_12345_abc', token), true);
  assert.equal(verifyShareToken('job', 'job_99999_xyz', token), false);
  assert.equal(verifyShareToken('compress', 'job_12345_abc', token), false);
  assert.equal(verifyShareToken('job', 'job_12345_abc', 'token-palsu'), false);

  const pub = toPublicJob({
    id: 'job_12345_abc',
    ownerSessionId: createSessionId(),
    url: 'https://example.com/v.mp4',
    title: 'Sample',
    platform: 'generic',
    platformName: 'Web Media',
    type: 'video',
    qualityId: 'best',
    qualityLabel: 'Kualitas Terbaik',
    status: 'completed',
    progress: 100,
    createdAt: Date.now(),
  });
  assert.equal('ownerSessionId' in pub, false);
  assert.equal(verifyShareToken('job', pub.id, pub.shareToken), true);
});

test('Filter listJobs(sessionId) Tidak Terpotong oleh Banjir Batch Sesi Lain', () => {
  const sessionA = createSessionId();
  const sessionB = createSessionId();
  const manager = getJobManager();
  const internalMap = manager['jobs'];

  const now = Date.now();
  const jobAId = `job_test_a_${now}`;
  internalMap.set(jobAId, {
    job: {
      id: jobAId,
      ownerSessionId: sessionA,
      url: 'https://example.com/a.mp4',
      title: 'Job Milik A',
      platform: 'generic',
      platformName: 'Web Media',
      type: 'video',
      qualityId: 'best',
      qualityLabel: 'Kualitas Terbaik',
      status: 'downloading',
      progress: 45,
      createdAt: now - 100000,
    },
    outputCandidates: new Set(),
  });

  const bIds = [];
  for (let i = 0; i < 35; i++) {
    const id = `job_test_b_${now}_${i}`;
    bIds.push(id);
    internalMap.set(id, {
      job: {
        id,
        ownerSessionId: sessionB,
        url: `https://example.com/b${i}.mp4`,
        title: `Job Milik B #${i}`,
        platform: 'generic',
        platformName: 'Web Media',
        type: 'video',
        qualityId: 'best',
        qualityLabel: 'Kualitas Terbaik',
        status: 'completed',
        progress: 100,
        createdAt: now + i,
      },
      outputCandidates: new Set(),
    });
  }

  try {
    const listA = manager.listJobs({ sessionId: sessionA, limit: 30 });
    assert.equal(listA.length, 1, 'Job milik sesi A harus tetap muncul meski sesi B punya 35 job lebih baru');
    assert.equal(listA[0].id, jobAId);
  } finally {
    internalMap.delete(jobAId);
    for (const id of bIds) internalMap.delete(id);
  }
});
