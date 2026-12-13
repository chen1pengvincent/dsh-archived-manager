/**
 * Verified tarball cache in the `cache` category.
 *
 * A cached file is re-verified against the release digest on every use: the
 * cache is a download optimization, never a trust boundary. Rebuilding the
 * cache is always safe because a missing/invalid file is downloaded again.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { UpdateError, verifyPackage } from './releases.js';
import { downloadAsset } from './releases.js';

/**
 * Cache path for one release asset.
 * @param updateCacheRoot - `dshPath('cache','archived-manager','update-cache')` or override.
 * @param release - verified release record.
 */
export function packageCachePath(updateCacheRoot, release) {
  if (!Number.isSafeInteger(release?.id) || !Number.isSafeInteger(release?.assetId) || !/^sha256:[a-f0-9]{64}$/.test(release?.digest ?? '')) {
    throw new UpdateError('state', '保存的更新记录无效。');
  }
  return join(updateCacheRoot, `${release.id}-${release.assetId}-${release.digest.slice(7)}.tgz`);
}

/**
 * Ensure one verified tarball is cached; returns its path.
 * @param updateCacheRoot - cache directory.
 * @param release - verified release record.
 * @param fetchImpl - fetch implementation (tests).
 */
export async function cacheRelease(updateCacheRoot, release, fetchImpl = fetch) {
  const destination = packageCachePath(updateCacheRoot, release);
  try { verifyPackage(await fs.readFile(destination), release); return destination; }
  catch (error) { if (error?.code !== 'ENOENT' && !(error instanceof UpdateError)) throw error; }
  let bytes;
  try { bytes = await downloadAsset(release, fetchImpl); }
  catch (error) { if (error instanceof UpdateError) throw error; throw new UpdateError('network', '安装包下载失败，请检查网络后重试。'); }
  verifyPackage(bytes, release);
  await fs.mkdir(updateCacheRoot, { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.tmp`;
  await fs.writeFile(temporary, bytes, { mode: 0o600 });
  await fs.rename(temporary, destination);
  return destination;
}

/** Re-verify a cached tarball and return its path. */
export async function verifyCachedRelease(updateCacheRoot, release) {
  const path = packageCachePath(updateCacheRoot, release);
  verifyPackage(await fs.readFile(path), release);
  return path;
}
