/**
 * Compatibility facade; release discovery and cache live under
 * `lib/updater/`. The exported names and behavior are unchanged.
 */
export {
  PACKAGE_NAME,
  REPOSITORY,
  UpdateError,
  isVersion,
  compareVersions,
  stableAssetUrl,
  validateRelease,
  fetchReleaseJson,
  latestRelease,
  releaseById,
  releaseByVersion,
  verifyPackage,
  downloadAsset,
} from './updater/releases.js';
export { packageCachePath, cacheRelease, verifyCachedRelease } from './updater/cache.js';
