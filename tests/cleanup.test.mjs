import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getCleanupService } from '../src/lib/cleanup-service.ts';
import { getConfig } from '../src/lib/config.ts';

test('CleanupService Menghapus Berkas Kedaluwarsa Tanpa Menyentuh Berkas Baru & .part', () => {
  const config = getConfig();
  const previewDir = path.join(config.downloadDir, 'previews');
  if (!fs.existsSync(previewDir)) {
    fs.mkdirSync(previewDir, { recursive: true });
  }

  const now = Date.now();
  const suffix = `test_${now}`;
  const oldFile = path.join(previewDir, `old_${suffix}.mp4`);
  const newFile = path.join(previewDir, `new_${suffix}.mp4`);
  const partFile = path.join(previewDir, `active_${suffix}.mp4.part`);

  fs.writeFileSync(oldFile, 'sample data video lama');
  const threeHoursAgo = (now - 3 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(oldFile, threeHoursAgo, threeHoursAgo);

  fs.writeFileSync(newFile, 'sample data video baru');
  fs.writeFileSync(partFile, 'sedang diunduh');
  fs.utimesSync(partFile, threeHoursAgo, threeHoursAgo);

  try {
    const cleanup = getCleanupService();
    const res = cleanup.cleanFilesOlderThan(60);

    assert.ok(res.deletedFiles >= 1, 'Minimal 1 berkas lama harus terhapus');
    assert.equal(fs.existsSync(oldFile), false, 'Berkas lama harus terhapus');
    assert.equal(fs.existsSync(newFile), true, 'Berkas baru harus tetap ada');
    assert.equal(fs.existsSync(partFile), true, 'Berkas .part aktif harus dilindungi');
  } finally {
    for (const f of [oldFile, newFile, partFile]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
});
